import type { FastifyInstance } from "fastify";
import type { ScanService } from "../service/scan-service.js";

interface SubmitBody {
  repositoryUrl: string;
}

interface ScanParams {
  scanId: string;
}

type UrlValidation = { repositoryUrl: string } | { error: string };

function validateGithubUrl(value: string): UrlValidation {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return { error: "repositoryUrl must use https" };
    if (url.hostname !== "github.com") return { error: "repositoryUrl host must be github.com" };
    if (url.username || url.password) return { error: "repositoryUrl must not contain credentials" };
    if (url.search || url.hash) return { error: "repositoryUrl must not contain a query or fragment" };
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length !== 2 || segments.some((segment) => segment === "." || segment === "..")) {
      return { error: "repositoryUrl must have the form https://github.com/<owner>/<repo>" };
    }
    return { repositoryUrl: url.toString() };
  } catch {
    return { error: "repositoryUrl must be a valid URL" };
  }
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
      const validation = validateGithubUrl(request.body.repositoryUrl);
      if ("error" in validation) {
        return reply.code(400).send({ error: validation.error });
      }
      const submission = await service.submitScan(validation.repositoryUrl);
      return reply.code(202).send(submission);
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
      return reply.send(scan);
    },
  );
}
