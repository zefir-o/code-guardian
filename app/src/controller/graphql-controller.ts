import type { FastifyInstance } from "fastify";
import { buildSchema, execute, GraphQLError, parse, validate } from "graphql";
import { InvalidRepositoryUrlError } from "../service/errors.js";
import type { ScanService } from "../service/scan-service.js";

const schema = buildSchema(`
  type Scan {
    id: ID!
    status: String!
    error: String
    errorCode: String
    criticalVulnerabilities: [Vulnerability!]
    nextCursor: String
  }

  type Vulnerability {
    VulnerabilityID: String!
    PkgName: String!
    InstalledVersion: String!
    FixedVersion: String
    Title: String
    Severity: String!
  }

  type Query {
    scan(id: ID!, limit: Int, cursor: String): Scan
  }

  type Mutation {
    submitScan(repositoryUrl: String!): Scan!
  }
`);

interface GraphqlBody {
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string;
}

interface SubmitScanArguments {
  repositoryUrl: string;
}

interface ScanArguments {
  id: string;
  limit?: number;
  cursor?: string;
}

function badUserInput(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function resolverError(app: FastifyInstance, error: unknown): GraphQLError {
  if (error instanceof GraphQLError) return error;
  if (error instanceof InvalidRepositoryUrlError) return badUserInput(error.message);
  app.log.error(
    { error: error instanceof Error ? error.message : String(error) },
    "GraphQL scan resolver failed",
  );
  return new GraphQLError("Internal server error", {
    extensions: { code: "INTERNAL_SERVER_ERROR" },
  });
}

export function registerGraphqlController(app: FastifyInstance, service: ScanService): void {
  app.post<{ Body: GraphqlBody }>(
    "/api/graphql",
    {
      schema: {
        body: {
          type: "object",
          required: ["query"],
          additionalProperties: false,
          properties: {
            query: { type: "string", minLength: 1 },
            variables: { type: "object" },
            operationName: { type: "string", minLength: 1 },
          },
        },
      },
    },
    async (request) => {
      let document;
      try {
        document = parse(request.body.query);
      } catch (error) {
        if (error instanceof GraphQLError) return { errors: [error] };
        throw error;
      }
      const validationErrors = validate(schema, document);
      if (validationErrors.length > 0) return { errors: validationErrors };
      return execute({
        schema,
        document,
        variableValues: request.body.variables,
        operationName: request.body.operationName,
        rootValue: {
          async submitScan(arguments_: SubmitScanArguments) {
            try {
              if (arguments_.repositoryUrl.length < 1 || arguments_.repositoryUrl.length > 2048) {
                throw badUserInput("repositoryUrl must contain between 1 and 2048 characters");
              }
              const submission = await service.submitScan(arguments_.repositoryUrl);
              return { id: submission.scanId, status: submission.status };
            } catch (error) {
              throw resolverError(app, error);
            }
          },
          async scan(arguments_: ScanArguments) {
            try {
              if (arguments_.id.length < 1 || arguments_.id.length > 100) {
                throw badUserInput("id must contain between 1 and 100 characters");
              }
              if (
                arguments_.limit !== undefined
                && (!Number.isInteger(arguments_.limit) || arguments_.limit < 1 || arguments_.limit > 500)
              ) {
                throw badUserInput("limit must be an integer between 1 and 500");
              }
              if (arguments_.cursor !== undefined) {
                const cursor = Number(arguments_.cursor);
                if (
                  arguments_.cursor.length > 16
                  || !/^[0-9]+$/.test(arguments_.cursor)
                  || !Number.isSafeInteger(cursor)
                  || cursor < 1
                ) {
                  throw badUserInput("cursor must be a positive safe-integer decimal string");
                }
              }
              const scan = await service.getScan(arguments_.id, {
                limit: arguments_.limit ?? 500,
                ...(arguments_.cursor !== undefined
                  ? { cursor: String(Number(arguments_.cursor)) }
                  : {}),
              });
              if (!scan) {
                throw new GraphQLError("Scan not found", { extensions: { code: "NOT_FOUND" } });
              }
              if (scan.status === "Finished" && !Array.isArray(scan.criticalVulnerabilities)) {
                throw new Error("GraphQL finished scan must use a bounded finding page");
              }
              const { scanId, ...result } = scan;
              return {
                id: scanId,
                ...result,
                criticalVulnerabilities: scan.status === "Finished" ? scan.criticalVulnerabilities : null,
              };
            } catch (error) {
              throw resolverError(app, error);
            }
          },
        },
      });
    },
  );
}
