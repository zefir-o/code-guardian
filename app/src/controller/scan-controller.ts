import type { FastifyInstance } from "fastify";
import { Readable } from "node:stream";
import { InvalidRepositoryUrlError, OperationOverloadError, ScanSubmissionOverloadError } from "../service/errors.js";
import { HTTP_MAX_BODY_BYTES } from "./http-limits.js";
import { GraphqlResponseGate, releaseAfterResponse } from "./graphql-controller.js";
import type { FinishedScanPageResult, FinishedScanResult, ScanService } from "../service/scan-service.js";

const REST_FINISHED_RESPONSE_RESERVATION_BYTES = 8 * 1024 ** 2;

interface SubmitBody {
  repositoryUrl: string;
}

interface ScanParams {
  scanId: string;
}

interface ScanQuery {
  limit?: string;
  cursor?: string;
}

export const FINISHED_RESPONSE_BUFFER_BYTES = 64 * 1024;

export function finishedResponse(app: FastifyInstance, scan: FinishedScanResult): Readable {
  async function* chunks(): AsyncGenerator<string> {
    yield `{"scanId":${JSON.stringify(scan.scanId)},"status":"Finished","criticalVulnerabilities":[`;
    let first = true;
    try {
      for await (const finding of scan.criticalVulnerabilities) {
        yield `${first ? "" : ","}${JSON.stringify(finding)}`;
        first = false;
      }
    } catch (error) {
      app.log.error(
        { scanId: scan.scanId, error: error instanceof Error ? error.message : String(error) },
        "finished scan response stream failed",
      );
      throw error;
    }
    yield "]}";
  }
  return Readable.from(chunks(), {
    objectMode: false,
    highWaterMark: FINISHED_RESPONSE_BUFFER_BYTES,
  });
}

function isStreamedFinishedScan(
  scan: FinishedScanResult | FinishedScanPageResult,
): scan is FinishedScanResult {
  return !Array.isArray(scan.criticalVulnerabilities);
}

export function registerScanController(app: FastifyInstance, service: ScanService): void {
  const responseGate = new GraphqlResponseGate();
  app.addHook("onClose", async () => { responseGate.close(); });
  app.post<{ Body: SubmitBody }>(
    "/api/scan",
    {
      bodyLimit: 8 * 1024,
      schema: {
        body: {
          type: "object",
          required: ["repositoryUrl"],
          additionalProperties: false,
          properties: { repositoryUrl: { type: "string", minLength: 1, maxLength: 2048 } },
        },
      },
    },
    async (request, reply) => {
      try {
        const submission = await service.submitScan(request.body.repositoryUrl);
        return reply.code(202).send(submission);
      } catch (error) {
        if (error instanceof InvalidRepositoryUrlError) {
          return reply.code(400).send({ error: error.message });
        }
        if (error instanceof ScanSubmissionOverloadError) {
          return reply.code(503).header("Retry-After", "1").send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.get<{ Params: ScanParams; Querystring: ScanQuery }>(
    "/api/scan/:scanId",
    {
      schema: {
        params: {
          type: "object",
          required: ["scanId"],
          properties: { scanId: { type: "string", minLength: 1, maxLength: 100 } },
        },
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            limit: { type: "string", pattern: "^[0-9]+$", maxLength: 16 },
            cursor: { type: "string", pattern: "^[0-9]+$", maxLength: 16 },
          },
        },
      },
    },
    async (request, reply) => {
      const limit = request.query.limit === undefined ? undefined : Number(request.query.limit);
      const cursor = request.query.cursor === undefined ? undefined : Number(request.query.cursor);
      if (
        (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)) ||
        (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 1))
      ) {
        return reply.code(400).send({ error: "invalid finding pagination" });
      }
      const page = limit === undefined && cursor === undefined
        ? undefined
        : { ...(limit !== undefined ? { limit } : {}), ...(cursor !== undefined ? { cursor: String(cursor) } : {}) };
      let settleExecution: (() => void) | undefined;
      try {
        const scan = await service.getScan(request.params.scanId, page, request.signal);
        if (!scan) return reply.code(404).send({ error: "scan not found" });
        if (scan.status === "Finished") {
          const onAbort = (): void => {
            if (!reply.sent) reply.hijack();
            reply.raw.destroy();
          };
          request.signal.addEventListener("abort", onAbort, { once: true });
          let release: () => void;
          try {
            release = await responseGate.acquire(REST_FINISHED_RESPONSE_RESERVATION_BYTES, request.signal);
          } catch (error) {
            request.signal.removeEventListener("abort", onAbort);
            throw error;
          }
          if (request.signal.aborted || reply.raw.destroyed || reply.raw.writableEnded) {
            request.signal.removeEventListener("abort", onAbort);
            release();
            if (!reply.sent) reply.hijack();
            return reply;
          }
          settleExecution = releaseAfterResponse(reply, request.signal, onAbort, release);
        }
        if (scan.status === "Finished" && isStreamedFinishedScan(scan)) {
          return reply.type("application/json; charset=utf-8").send(finishedResponse(app, scan));
        }
        return reply.send(scan);
      } catch (error) {
        if (request.signal.aborted || reply.raw.destroyed || reply.raw.writableEnded) {
          if (!reply.sent) reply.hijack();
          return reply;
        }
        if (error instanceof OperationOverloadError) {
          return reply.code(503).header("Retry-After", "1").send({ error: error.message });
        }
        throw error;
      } finally {
        settleExecution?.();
      }
    },
  );
}
