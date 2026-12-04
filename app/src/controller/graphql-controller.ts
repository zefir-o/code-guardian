import type { FastifyInstance } from "fastify";
import {
  buildSchema,
  execute,
  getOperationAST,
  GraphQLError,
  Kind,
  Lexer,
  parse,
  Source,
  TokenKind,
  validate,
} from "graphql";
import type {
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLResolveInfo,
  SelectionSetNode,
} from "graphql";
import { InvalidRepositoryUrlError, OperationOverloadError, ScanSubmissionOverloadError } from "../service/errors.js";
import { HTTP_MAX_BODY_BYTES } from "./http-limits.js";
import type { ScanService } from "../service/scan-service.js";

const DEFAULT_FINDING_LIMIT = 500;
const MAX_ROOT_FIELDS = 10;
const MAX_MUTATIONS = 1;
const MAX_OPERATION_FINDINGS = 500;
const MAX_OPERATION_RESPONSE_FIELDS = 4_096;
const MAX_DOCUMENT_DEPTH = 50;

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
  limit?: number | null;
  cursor?: string | null;
}

function documentDepthError(): GraphQLError {
  return badUserInput(`GraphQL documents may not exceed nesting depth ${MAX_DOCUMENT_DEPTH}`);
}

function sourceExceedsDepth(source: string): boolean {
  const lexer = new Lexer(new Source(source));
  let depth = 0;
  for (let token = lexer.advance(); token.kind !== TokenKind.EOF; token = lexer.advance()) {
    if (token.kind === TokenKind.BRACE_L || token.kind === TokenKind.BRACKET_L || token.kind === TokenKind.PAREN_L) {
      depth += 1;
      if (depth > MAX_DOCUMENT_DEPTH) return true;
    } else if (
      token.kind === TokenKind.BRACE_R
      || token.kind === TokenKind.BRACKET_R
      || token.kind === TokenKind.PAREN_R
    ) {
      depth -= 1;
    }
  }
  return false;
}

function collectFragments(document: DocumentNode): Map<string, FragmentDefinitionNode> {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) fragments.set(definition.name.value, definition);
  }
  return fragments;
}

function documentExceedsDepth(
  document: DocumentNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): boolean {
  const pending: Array<{ selectionSet: SelectionSetNode; depth: number }> = [];
  const deepestFragmentExpansions = new Map<string, number>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION || definition.kind === Kind.FRAGMENT_DEFINITION) {
      pending.push({ selectionSet: definition.selectionSet, depth: 1 });
    }
  }
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    if (current.depth > MAX_DOCUMENT_DEPTH) return true;
    for (const selection of current.selectionSet.selections) {
      if (selection.kind === Kind.FIELD && selection.selectionSet) {
        pending.push({ selectionSet: selection.selectionSet, depth: current.depth + 1 });
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        pending.push({ selectionSet: selection.selectionSet, depth: current.depth + 1 });
      } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
        const fragment = fragments.get(selection.name.value);
        const depth = current.depth + 1;
        const previousDepth = deepestFragmentExpansions.get(selection.name.value);
        if (fragment && (previousDepth === undefined || depth > previousDepth)) {
          deepestFragmentExpansions.set(selection.name.value, depth);
          pending.push({ selectionSet: fragment.selectionSet, depth });
        }
      }
    }
  }
  return false;
}

function collectFields(
  selectionSets: readonly SelectionSetNode[],
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): Map<string, FieldNode[]> {
  const fields = new Map<string, FieldNode[]>();
  const visitedFragments = new Set<string>();
  const pending = [...selectionSets];
  while (pending.length > 0) {
    const selectionSet = pending.pop();
    if (!selectionSet) continue;
    for (const selection of selectionSet.selections) {
      if (selection.kind === Kind.FIELD) {
        const responseKey = selection.alias?.value ?? selection.name.value;
        const mergedFields = fields.get(responseKey);
        if (mergedFields) mergedFields.push(selection);
        else fields.set(responseKey, [selection]);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        pending.push(selection.selectionSet);
      } else if (!visitedFragments.has(selection.name.value)) {
        visitedFragments.add(selection.name.value);
        const fragment = fragments.get(selection.name.value);
        if (fragment) pending.push(fragment.selectionSet);
      }
    }
  }
  return fields;
}

function collectRootFields(
  operation: NonNullable<ReturnType<typeof getOperationAST>>,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): Map<string, FieldNode[]> {
  return collectFields([operation.selectionSet], fragments);
}

function findingPageCount(
  fields: readonly FieldNode[],
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
): number {
  const selections = collectFields(
    fields.flatMap((field) => field.selectionSet ? [field.selectionSet] : []),
    fragments,
  );
  let findingFields = 0;
  let nextCursorRequested = false;
  for (const selected of selections.values()) {
    const field = selected[0];
    if (field?.name.value === "criticalVulnerabilities") findingFields += 1;
    if (field?.name.value === "nextCursor") nextCursorRequested = true;
  }
  return Math.max(findingFields, nextCursorRequested ? 1 : 0);
}

function responseFieldCount(
  operation: NonNullable<ReturnType<typeof getOperationAST>>,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  variables: Record<string, unknown> | undefined,
): number {
  function visit(
    selectionSets: readonly SelectionSetNode[],
    findingLimit: number,
    root: boolean,
  ): number {
    let count = 0;
    for (const fields of collectFields(selectionSets, fragments).values()) {
      const field = fields[0];
      if (!field) continue;
      const childSelectionSets = fields.flatMap((selected) => selected.selectionSet ? [selected.selectionSet] : []);
      const childFindingLimit = root && field.name.value === "scan"
        ? requestedFindingLimit(field, operation, variables)
        : findingLimit;
      const childCount = childSelectionSets.length > 0
        ? visit(childSelectionSets, childFindingLimit, false)
        : 0;
      count += 1 + (field.name.value === "criticalVulnerabilities" ? findingLimit * childCount : childCount);
      if (count > MAX_OPERATION_RESPONSE_FIELDS) return count;
    }
    return count;
  }

  return visit([operation.selectionSet], DEFAULT_FINDING_LIMIT, true);
}

function requestedFindingLimit(
  field: FieldNode,
  operation: NonNullable<ReturnType<typeof getOperationAST>>,
  variables: Record<string, unknown> | undefined,
): number {
  const argument = field.arguments?.find((candidate) => candidate.name.value === "limit");
  if (!argument) return DEFAULT_FINDING_LIMIT;
  if (argument.value.kind === Kind.INT) {
    const limit = Number(argument.value.value);
    return Number.isInteger(limit) && limit >= 1 && limit <= DEFAULT_FINDING_LIMIT
      ? limit
      : DEFAULT_FINDING_LIMIT;
  }
  if (argument.value.kind !== Kind.VARIABLE) return DEFAULT_FINDING_LIMIT;
  const name = argument.value.name.value;
  if (variables && Object.hasOwn(variables, name)) {
    const limit = variables[name];
    return typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= DEFAULT_FINDING_LIMIT
      ? limit
      : DEFAULT_FINDING_LIMIT;
  }
  const definition = operation.variableDefinitions?.find((candidate) => candidate.variable.name.value === name);
  if (definition?.defaultValue?.kind === Kind.INT) {
    const limit = Number(definition.defaultValue.value);
    if (Number.isInteger(limit) && limit >= 1 && limit <= DEFAULT_FINDING_LIMIT) return limit;
  }
  return DEFAULT_FINDING_LIMIT;
}

function operationCostError(
  document: DocumentNode,
  operationName: string | undefined,
  variables: Record<string, unknown> | undefined,
): GraphQLError | undefined {
  const operation = getOperationAST(document, operationName);
  if (!operation) return undefined;
  const fragments = collectFragments(document);
  const rootFields = collectRootFields(operation, fragments);
  if (rootFields.size > MAX_ROOT_FIELDS) {
    return badUserInput(`GraphQL operations may contain at most ${MAX_ROOT_FIELDS} root fields`);
  }
  const mutations = [...rootFields.values()]
    .filter((fields) => fields[0]?.name.value === "submitScan").length;
  if (mutations > MAX_MUTATIONS) {
    return badUserInput(`GraphQL operations may contain at most ${MAX_MUTATIONS} mutation`);
  }
  let requestedFindings = 0;
  for (const fields of rootFields.values()) {
    const field = fields[0];
    if (!field || field.name.value !== "scan") continue;
    const pages = findingPageCount(fields, fragments);
    if (pages === 0) continue;
    requestedFindings += pages * requestedFindingLimit(field, operation, variables);
    if (requestedFindings > MAX_OPERATION_FINDINGS) {
      return badUserInput(`GraphQL operations may request at most ${MAX_OPERATION_FINDINGS} findings in total`);
    }
  }
  if (responseFieldCount(operation, fragments, variables) > MAX_OPERATION_RESPONSE_FIELDS) {
    return badUserInput(
      `GraphQL operations may contain at most ${MAX_OPERATION_RESPONSE_FIELDS} expanded response fields`,
    );
  }
  return undefined;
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
      bodyLimit: HTTP_MAX_BODY_BYTES,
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
    async (request, reply) => {
      try {
        if (sourceExceedsDepth(request.body.query)) return { errors: [documentDepthError()] };
        const document = parse(request.body.query);
        if (documentExceedsDepth(document, collectFragments(document))) {
          return { errors: [documentDepthError()] };
        }
        const validationErrors = validate(schema, document);
        if (validationErrors.length > 0) return { errors: validationErrors };
        const costError = operationCostError(document, request.body.operationName, request.body.variables);
        if (costError) return { errors: [costError] };
        return await execute({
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
                if (error instanceof ScanSubmissionOverloadError) {
                  reply.code(503).header("Retry-After", "1");
                  throw new GraphQLError(error.message, { extensions: { code: "SERVICE_UNAVAILABLE" } });
                }
                throw resolverError(app, error);
              }
            },
            async scan(arguments_: ScanArguments, _context: unknown, info: GraphQLResolveInfo) {
              try {
                const limit = arguments_.limit ?? undefined;
                const cursorArgument = arguments_.cursor ?? undefined;
                if (arguments_.id.length < 1 || arguments_.id.length > 100) {
                  throw badUserInput("id must contain between 1 and 100 characters");
                }
                if (
                  limit !== undefined
                  && (!Number.isInteger(limit) || limit < 1 || limit > DEFAULT_FINDING_LIMIT)
                ) {
                  throw badUserInput("limit must be an integer between 1 and 500");
                }
                if (cursorArgument !== undefined) {
                  const cursor = Number(cursorArgument);
                  if (
                    cursorArgument.length > 16
                    || !/^[0-9]+$/.test(cursorArgument)
                    || !Number.isSafeInteger(cursor)
                    || cursor < 1
                  ) {
                    throw badUserInput("cursor must be a positive safe-integer decimal string");
                  }
                }
                const fragments = new Map(Object.entries(info.fragments));
                if (findingPageCount(info.fieldNodes, fragments) === 0) {
                  const scan = await service.getScanMetadata(arguments_.id, request.signal);
                  if (!scan) {
                    throw new GraphQLError("Scan not found", { extensions: { code: "NOT_FOUND" } });
                  }
                  const { scanId, ...result } = scan;
                  return { id: scanId, ...result };
                }
                const scan = await service.getScan(arguments_.id, {
                  limit: limit ?? DEFAULT_FINDING_LIMIT,
                  ...(cursorArgument !== undefined ? { cursor: String(Number(cursorArgument)) } : {}),
                }, request.signal);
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
                if (error instanceof OperationOverloadError) {
                  reply.code(503).header("Retry-After", "1");
                  throw new GraphQLError(error.message, { extensions: { code: "SERVICE_UNAVAILABLE" } });
                }
                throw resolverError(app, error);
              }
            },
          },
        });
      } catch (error) {
        if (error instanceof GraphQLError) return { errors: [error] };
        if (error instanceof RangeError) return { errors: [documentDepthError()] };
        throw error;
      }
    },
  );
}
