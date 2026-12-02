import type { FastifyInstance } from "fastify";
import { Readable } from "node:stream";
import { InvalidRepositoryUrlError } from "../service/errors.js";
import type { FinishedScanResult, ScanService } from "../service/scan-service.js";

interface SubmitBody {
  repositoryUrl: string;
}

interface ScanParams {
  scanId: string;
}

function finishedResponse(app: FastifyInstance, scan: FinishedScanResult): Readable {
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
  return Readable.from(chunks());
}

export function registerScanController(app: FastifyInstance, service: ScanService): void {
  app.post<{ Body: SubmitBody }>(
    "/api/scan",
    {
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
        throw error;
      }
    },
  );

  app.get<{ Params: ScanParams }>(
    "/api/scan/:scanId",
    {
      schema: {
        params: {
          type: "object",
          required: ["scanId"],
          properties: { scanId: { type: "string", minLength: 1, maxLength: 100 } },
        },
      },
    },
    async (request, reply) => {
      const scan = await service.getScan(request.params.scanId);
      if (!scan) return reply.code(404).send({ error: "scan not found" });
      if (scan.status === "Finished") {
        return reply.type("application/json; charset=utf-8").send(finishedResponse(app, scan));
      }
      return reply.send(scan);
    },
  );
}
