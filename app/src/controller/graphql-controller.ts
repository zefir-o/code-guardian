import type { FastifyInstance, FastifyReply } from "fastify";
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
const MAX_OPERATION_RESPONSE_BYTES = 16 * 1024 ** 2;
const MAX_AGGREGATE_RESPONSE_BYTES = MAX_OPERATION_RESPONSE_BYTES;
const MAX_RESPONSE_WAITERS = 4;
const RESPONSE_WAIT_TIMEOUT_MS = 5_000;
const RESPONSE_TIMEOUT_MS = 30_000;
const MAX_STORED_FINDING_PAGE_BYTES = 1024 ** 2;
const MAX_JSON_STRING_ESCAPE_EXPANSION = 6;
const GRAPHQL_RESULT_OVERHEAD_BYTES = 16;
const VARIABLE_FINDING_FIELDS = new Set([
  "VulnerabilityID",
  "PkgName",
  "InstalledVersion",
  "FixedVersion",
  "Title",
]);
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

function responseByteCost(
  operation: NonNullable<ReturnType<typeof getOperationAST>>,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  variables: Record<string, unknown> | undefined,
): number {
  function vulnerabilityArrayCost(
    selectionSets: readonly SelectionSetNode[],
    findingLimit: number,
  ): number {
    const fields = collectFields(selectionSets, fragments);
    const sourceFieldMultiplicity = new Map<string, number>();
    let responseKeyBytes = 0;
    let variableFieldCount = 0;
    let fixedFieldValueBytes = 0;
    for (const [responseKey, selected] of fields) {
      responseKeyBytes += Buffer.byteLength(responseKey) + 3;
      const sourceName = selected[0]?.name.value;
      if (!sourceName) continue;
      if (!VARIABLE_FINDING_FIELDS.has(sourceName)) {
        fixedFieldValueBytes += findingLimit * (sourceName === "Severity" ? 10 : 15);
        continue;
      }
      variableFieldCount += 1;
      const multiplicity = (sourceFieldMultiplicity.get(sourceName) ?? 0) + 1;
      sourceFieldMultiplicity.set(sourceName, multiplicity);
    }

    // Finding pages retain at most 1 MiB across variable-length source strings.
    // If response aliases select the same source string, the largest alias
    // multiplicity prices the worst possible distribution of those bytes.
    const maximumMultiplicity = Math.max(0, ...sourceFieldMultiplicity.values());
    const stringValueBytes = MAX_STORED_FINDING_PAGE_BYTES
      * MAX_JSON_STRING_ESCAPE_EXPANSION
      * maximumMultiplicity;
    const valueSyntaxBytes = 4 * variableFieldCount * findingLimit;
    const objectBytes = findingLimit * (2 + fields.size + responseKeyBytes);
    return 2 + findingLimit + stringValueBytes + fixedFieldValueBytes + valueSyntaxBytes + objectBytes;
  }

  function scanScalarCost(fieldName: string): number {
    switch (fieldName) {
      case "id": return 2 + 100 * MAX_JSON_STRING_ESCAPE_EXPANSION;
      case "status": return 2 + 16 * MAX_JSON_STRING_ESCAPE_EXPANSION;
      case "error": return 2 + 4_000 * MAX_JSON_STRING_ESCAPE_EXPANSION;
      case "errorCode": return 2 + 32 * MAX_JSON_STRING_ESCAPE_EXPANSION;
      case "nextCursor": return 2 + 16;
      case "__typename": return 2 + 16;
      default: return 4;
    }
  }

  function visit(
    selectionSets: readonly SelectionSetNode[],
    findingLimit: number,
    root: boolean,
  ): number {
    const fields = collectFields(selectionSets, fragments);
    let cost = 2 + fields.size;
    for (const [responseKey, selectedFields] of fields) {
      const field = selectedFields[0];
      if (!field) continue;
      cost += Buffer.byteLength(responseKey) + 3;
      const childSelectionSets = selectedFields.flatMap(
        (selected) => selected.selectionSet ? [selected.selectionSet] : [],
      );
      const childFindingLimit = root && field.name.value === "scan"
        ? requestedFindingLimit(field, operation, variables)
        : findingLimit;
      if (field.name.value === "criticalVulnerabilities") {
        cost += vulnerabilityArrayCost(childSelectionSets, childFindingLimit);
      } else if (childSelectionSets.length > 0) {
        cost += visit(childSelectionSets, childFindingLimit, false);
      } else {
        cost += scanScalarCost(field.name.value);
      }
      if (cost > MAX_OPERATION_RESPONSE_BYTES) return cost;
    }
    return cost;
  }

  return GRAPHQL_RESULT_OVERHEAD_BYTES + visit([operation.selectionSet], DEFAULT_FINDING_LIMIT, true);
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
  if (responseByteCost(operation, fragments, variables) > MAX_OPERATION_RESPONSE_BYTES) {
    return badUserInput(
      `GraphQL operations may not exceed ${MAX_OPERATION_RESPONSE_BYTES} estimated serialized response bytes`,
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

type ReleaseResponseReservation = () => void;

interface ResponseWaiter {
  readonly bytes: number;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly resolve: (release: ReleaseResponseReservation) => void;
  readonly reject: (error: Error) => void;
  timeout?: NodeJS.Timeout;
}

function abortError(): Error {
  const error = new Error("operation aborted");
  error.name = "AbortError";
  return error;
}

export class GraphqlResponseGate {
  private reservedBytes = 0;
  private accepting = true;
  private readonly waiting: ResponseWaiter[] = [];

  async acquire(bytes: number, signal: AbortSignal | undefined): Promise<ReleaseResponseReservation> {
    if (signal?.aborted) throw abortError();
    if (!this.accepting) throw new OperationOverloadError();
    if (this.waiting.length === 0 && this.reservedBytes + bytes <= MAX_AGGREGATE_RESPONSE_BYTES) {
      return this.reserve(bytes);
    }
    if (this.waiting.length >= MAX_RESPONSE_WAITERS) throw new OperationOverloadError();
    return new Promise<ReleaseResponseReservation>((resolve, reject) => {
      const waiter: ResponseWaiter = {
        bytes,
        signal,
        onAbort: () => {
          this.remove(waiter);
          reject(abortError());
          this.drain();
        },
        resolve,
        reject,
      };
      this.waiting.push(waiter);
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      waiter.timeout = setTimeout(() => {
        this.remove(waiter);
        reject(new OperationOverloadError());
        this.drain();
      }, RESPONSE_WAIT_TIMEOUT_MS);
      waiter.timeout.unref();
    });
  }

  close(): void {
    this.accepting = false;
    const waiting = this.waiting.splice(0);
    for (const waiter of waiting) {
      this.cleanup(waiter);
      waiter.reject(new OperationOverloadError());
    }
  }

  private reserve(bytes: number): ReleaseResponseReservation {
    this.reservedBytes += bytes;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reservedBytes -= bytes;
      this.drain();
    };
  }

  private drain(): void {
    while (this.accepting && this.waiting.length > 0) {
      const next = this.waiting[0];
      if (!next || this.reservedBytes + next.bytes > MAX_AGGREGATE_RESPONSE_BYTES) return;
      this.waiting.shift();
      this.cleanup(next);
      next.resolve(this.reserve(next.bytes));
    }
  }

  private remove(waiter: ResponseWaiter): void {
    const index = this.waiting.indexOf(waiter);
    if (index >= 0) this.waiting.splice(index, 1);
    this.cleanup(waiter);
  }

  private cleanup(waiter: ResponseWaiter): void {
    waiter.signal?.removeEventListener("abort", waiter.onAbort);
    if (waiter.timeout) clearTimeout(waiter.timeout);
  }
}

export function releaseAfterResponse(
  reply: FastifyReply,
  signal: AbortSignal,
  onAbort: () => void,
  release: ReleaseResponseReservation,
): () => void {
  let executionSettled = false;
  let responseCompleted = false;
  let released = false;
  const releaseWhenSettled = (): void => {
    if (released || !executionSettled || !responseCompleted) return;
    released = true;
    release();
  };
  const timeout = setTimeout(onAbort, RESPONSE_TIMEOUT_MS);
  timeout.unref();
  const completed = (): void => {
    if (responseCompleted) return;
    responseCompleted = true;
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
    reply.raw.off("finish", completed);
    reply.raw.off("close", completed);
    releaseWhenSettled();
  };
  reply.raw.once("finish", completed);
  reply.raw.once("close", completed);
  return () => {
    executionSettled = true;
    releaseWhenSettled();
  };
}

export function registerGraphqlController(app: FastifyInstance, service: ScanService): void {
  const responseGate = new GraphqlResponseGate();
  app.addHook("onClose", async () => { responseGate.close(); });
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
      let settleExecution: (() => void) | undefined;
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
        const operation = getOperationAST(document, request.body.operationName);
        if (operation) {
          const bytes = responseByteCost(operation, collectFragments(document), request.body.variables);
          const onAbort = (): void => {
            if (!reply.sent) reply.hijack();
            reply.raw.destroy();
          };
          request.signal.addEventListener("abort", onAbort, { once: true });
          let release: ReleaseResponseReservation;
          try {
            release = await responseGate.acquire(bytes, request.signal);
          } catch (error) {
            request.signal.removeEventListener("abort", onAbort);
            throw error;
          }
          if (request.signal.aborted || reply.raw.destroyed || reply.raw.writableEnded) {
            request.signal.removeEventListener("abort", onAbort);
            release();
            throw abortError();
          }
          settleExecution = releaseAfterResponse(reply, request.signal, onAbort, release);
        }
        const result = await execute({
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
        if (request.signal.aborted || reply.raw.destroyed || reply.raw.writableEnded) {
          if (!reply.sent) reply.hijack();
          return reply;
        }
        return result;
      } catch (error) {
        if (request.signal.aborted || reply.raw.destroyed || reply.raw.writableEnded) {
          if (!reply.sent) reply.hijack();
          return reply;
        }
        if (error instanceof GraphQLError) return { errors: [error] };
        if (error instanceof OperationOverloadError) {
          reply.code(503).header("Retry-After", "1");
          return {
            errors: [new GraphQLError(error.message, { extensions: { code: "SERVICE_UNAVAILABLE" } })],
          };
        }
        if (error instanceof Error && error.name === "AbortError") {
          if (!reply.sent) reply.hijack();
          return reply;
        }
        if (error instanceof RangeError) return { errors: [documentDepthError()] };
        throw error;
      } finally {
        settleExecution?.();
      }
    },
  );
}
