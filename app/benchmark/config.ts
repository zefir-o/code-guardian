export const BENCHMARK_PROFILES = ["validation", "mixed", "real-scan", "soak", "load"] as const;

export type BenchmarkProfile = (typeof BENCHMARK_PROFILES)[number];
export type BenchmarkOperation = "run" | "report" | "compare" | "resume" | "corpus" | "help";

export interface BenchmarkRunConfig {
  readonly profile: BenchmarkProfile;
  readonly seed: number;
  readonly corpusVersion: string;
  readonly cases: number;
  readonly realScans: number;
  readonly concurrency: number;
  readonly scanConcurrency: number;
  readonly requestsPerSecond: number | null;
  readonly requestTimeoutMs: number;
  readonly scanTimeoutMs: number;
  readonly maxDurationMs: number;
  readonly maxDatabaseBytes: number;
  readonly batchSize: number;
  readonly target: string;
  readonly databaseUrl: string;
  readonly sampleFile: string | null;
  readonly sampleIntervalMs: number;
  readonly maxLatencyMs: number | null;
  readonly maxErrorRate: number | null;
  readonly minThroughput: number | null;
}

export interface RunCommand {
  readonly operation: "run";
  readonly config: BenchmarkRunConfig;
}

export interface IdCommand {
  readonly operation: "report" | "resume";
  readonly runId: string;
  readonly databaseUrl: string;
  readonly json: boolean;
}

export interface CompareCommand {
  readonly operation: "compare";
  readonly baseline: string;
  readonly candidate: string;
  readonly databaseUrl: string;
  readonly json: boolean;
  readonly maxLatencyMs: number | null;
  readonly maxErrorRate: number | null;
  readonly minThroughput: number | null;
}

export interface CorpusCommand {
  readonly operation: "corpus";
  readonly seed: number;
  readonly cases: number;
  readonly corpusVersion: string;
  readonly output: string | null;
}

export type BenchmarkCommand = RunCommand | IdCommand | CompareCommand | CorpusCommand | { readonly operation: "help" };

const DEFAULT_DATABASE_URL = "file:../data/code-guardian-benchmark.db";
const DEFAULT_TARGET = "http://127.0.0.1:3000";

export class BenchmarkConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BenchmarkConfigError";
  }
}

export function parseDuration(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  if (match === null) {
    throw new BenchmarkConfigError(`Invalid duration '${value}'; use e.g. 500ms, 30s, 15m, or 8h`);
  }
  const amount = Number(match[1]);
  const multiplier = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "ms" | "s" | "m" | "h"];
  return positiveSafeNumber(amount * multiplier, `duration '${value}'`);
}

export function parseByteSize(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(B|KiB|MiB|GiB)$/.exec(value);
  if (match === null) {
    throw new BenchmarkConfigError(`Invalid byte size '${value}'; use B, KiB, MiB, or GiB`);
  }
  const amount = Number(match[1]);
  const multiplier = { B: 1, KiB: 1_024, MiB: 1_048_576, GiB: 1_073_741_824 }[match[2] as "B" | "KiB" | "MiB" | "GiB"];
  return positiveSafeNumber(amount * multiplier, `byte size '${value}'`);
}

export function parseBenchmarkArguments(
  argv: readonly string[],
  environment: Readonly<Record<string, string | undefined>> = process.env,
): BenchmarkCommand {
  const [commandName, ...rest] = argv;
  const operation = commandName !== undefined && !commandName.startsWith("-") ? commandName : "run";
  const args = commandName !== undefined && !commandName.startsWith("-") ? rest : argv;
  if (operation === "help" || args.includes("--help")) {
    return { operation: "help" };
  }
  if (!["run", "report", "compare", "resume", "corpus"].includes(operation)) {
    throw new BenchmarkConfigError(`Unknown command '${operation}'; expected run, report, compare, resume, or corpus`);
  }
  const options = parseOptions(args);
  const databaseUrl = options.get("db") ?? environment.BENCHMARK_DATABASE_URL ?? DEFAULT_DATABASE_URL;
  assertSqliteUrl(databaseUrl);
  const json = options.has("json");

  if (operation === "report" || operation === "resume") {
    assertAllowedOptions(options, new Set(["run", "db", "json"]));
    return { operation, runId: requiredOption(options, "run"), databaseUrl, json };
  }
  if (operation === "compare") {
    assertAllowedOptions(options, new Set(["baseline", "candidate", "db", "json", "max-latency", "max-error-rate", "min-throughput"]));
    return {
      operation,
      baseline: requiredOption(options, "baseline"),
      candidate: requiredOption(options, "candidate"),
      databaseUrl,
      json,
      maxLatencyMs: optionalDuration(options, "max-latency"),
      maxErrorRate: optionalRate(options, "max-error-rate"),
      minThroughput: optionalPositiveNumber(options, "min-throughput"),
    };
  }
  if (operation === "corpus") {
    assertAllowedOptions(options, new Set(["seed", "cases", "corpus-version", "output"]));
    return {
      operation,
      seed: optionalInteger(options, "seed", 1, 0, Number.MAX_SAFE_INTEGER),
      cases: optionalInteger(options, "cases", 2_000, 2_000, 1_000_000),
      corpusVersion: options.get("corpus-version") ?? "v1",
      output: options.get("output") ?? null,
    };
  }

  const allowed = new Set([
    "profile", "seed", "corpus-version", "cases", "requests", "real-scans", "concurrency",
    "scan-concurrency", "rate", "request-timeout", "scan-timeout", "duration", "max-duration",
    "max-db-size", "batch-size", "target", "db", "sample-file", "sample-interval", "max-latency",
    "max-error-rate", "min-throughput", "json",
  ]);
  assertAllowedOptions(options, allowed);
  const profileValue = options.get("profile") ?? "validation";
  if (!(BENCHMARK_PROFILES as readonly string[]).includes(profileValue)) {
    throw new BenchmarkConfigError(`Invalid profile '${profileValue}'`);
  }
  const profile = profileValue as BenchmarkProfile;
  const defaultCases = profile === "load" ? 100_000 : profile === "real-scan" ? 1 : 2_000;
  const cases = options.has("requests")
    ? integerOption(options, "requests", 1, 1_000_000)
    : optionalInteger(options, "cases", defaultCases, 1, 1_000_000);
  if (options.has("requests") && profile !== "load") {
    throw new BenchmarkConfigError("--requests is only valid for the load profile");
  }
  if (options.has("requests") && options.has("cases")) {
    throw new BenchmarkConfigError("Use only one of --requests and --cases");
  }
  const realScans = optionalInteger(options, "real-scans", profile === "real-scan" ? 1 : 0, 0, cases);
  if (profile === "validation" && realScans !== 0) {
    throw new BenchmarkConfigError("The validation profile cannot create scan jobs");
  }
  if (profile === "real-scan" && realScans === 0) {
    throw new BenchmarkConfigError("The real-scan profile requires --real-scans greater than zero");
  }
  const duration = options.has("duration")
    ? parseDuration(requiredOption(options, "duration"))
    : options.has("max-duration")
      ? parseDuration(requiredOption(options, "max-duration"))
      : profile === "soak" ? 3_600_000 : 1_800_000;
  const target = options.get("target") ?? environment.BENCHMARK_TARGET ?? DEFAULT_TARGET;
  validateTarget(target, environment.BENCHMARK_TARGET_ALLOWLIST);
  const sampleIntervalMs = options.has("sample-interval") ? parseDuration(requiredOption(options, "sample-interval")) : 1_000;
  if (sampleIntervalMs < 100) {
    throw new BenchmarkConfigError("Sample interval must be at least 100ms");
  }

  return {
    operation: "run",
    config: {
      profile,
      seed: optionalInteger(options, "seed", 1, 0, Number.MAX_SAFE_INTEGER),
      corpusVersion: options.get("corpus-version") ?? "v1",
      cases,
      realScans,
      concurrency: optionalInteger(options, "concurrency", profile === "load" ? 20 : 4, 1, 1_000),
      scanConcurrency: optionalInteger(options, "scan-concurrency", 2, 1, 100),
      requestsPerSecond: optionalPositiveNumber(options, "rate"),
      requestTimeoutMs: options.has("request-timeout") ? parseDuration(requiredOption(options, "request-timeout")) : 10_000,
      scanTimeoutMs: options.has("scan-timeout") ? parseDuration(requiredOption(options, "scan-timeout")) : 300_000,
      maxDurationMs: duration,
      maxDatabaseBytes: options.has("max-db-size") ? parseByteSize(requiredOption(options, "max-db-size")) : 1_073_741_824,
      batchSize: optionalInteger(options, "batch-size", 100, 1, 1_000),
      target,
      databaseUrl,
      sampleFile: options.get("sample-file") ?? null,
      sampleIntervalMs,
      maxLatencyMs: optionalDuration(options, "max-latency"),
      maxErrorRate: optionalRate(options, "max-error-rate"),
      minThroughput: optionalPositiveNumber(options, "min-throughput"),
    },
  };
}

export const BENCHMARK_HELP = `Code Guardian benchmark harness

Usage:
  npm run bench -- --profile mixed --cases 2000 --seed 1 --real-scans 4
  npm run bench -- --profile soak --duration 8h --real-scans 1
  npm run bench -- --profile load --requests 100000 --concurrency 20
  npm run bench -- corpus --cases 2000
  npm run bench:report -- --run <id> [--json]
  npm run bench:compare -- --baseline <id> --candidate <id> [--json]
  npm run bench:resume -- --run <id>

Targets are restricted to loopback or the Compose host 'app'. Other hosts require
BENCHMARK_TARGET_ALLOWLIST=host[:port],... . Load runs create no jobs unless
--real-scans is explicitly greater than zero.
`;

function parseOptions(args: readonly string[]): Map<string, string> {
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === undefined || !argument.startsWith("--")) {
      throw new BenchmarkConfigError(`Unexpected argument '${argument ?? ""}'`);
    }
    const equals = argument.indexOf("=");
    const key = argument.slice(2, equals === -1 ? undefined : equals);
    const value = equals === -1 ? args[index + 1] : argument.slice(equals + 1);
    if (key.length === 0 || options.has(key)) {
      throw new BenchmarkConfigError(`Invalid or duplicate option '${argument}'`);
    }
    if (key === "json" && equals === -1) {
      options.set(key, "true");
      continue;
    }
    if (value === undefined || value.startsWith("--")) {
      throw new BenchmarkConfigError(`Option --${key} requires a value`);
    }
    options.set(key, value);
    if (equals === -1) {
      index += 1;
    }
  }
  return options;
}

function requiredOption(options: ReadonlyMap<string, string>, name: string): string {
  const value = options.get(name);
  if (value === undefined || value.length === 0) {
    throw new BenchmarkConfigError(`--${name} is required`);
  }
  return value;
}

function assertAllowedOptions(options: ReadonlyMap<string, string>, allowed: ReadonlySet<string>): void {
  for (const key of options.keys()) {
    if (!allowed.has(key)) {
      throw new BenchmarkConfigError(`Unknown option --${key}`);
    }
  }
}

function integerOption(options: ReadonlyMap<string, string>, name: string, minimum: number, maximum: number): number {
  const value = requiredOption(options, name);
  if (!/^\d+$/.test(value)) {
    throw new BenchmarkConfigError(`--${name} must be an integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new BenchmarkConfigError(`--${name} must be between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function optionalInteger(options: ReadonlyMap<string, string>, name: string, fallback: number, minimum: number, maximum: number): number {
  return options.has(name) ? integerOption(options, name, minimum, maximum) : fallback;
}

function optionalPositiveNumber(options: ReadonlyMap<string, string>, name: string): number | null {
  if (!options.has(name)) {
    return null;
  }
  const parsed = Number(requiredOption(options, name));
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new BenchmarkConfigError(`--${name} must be a positive finite number`);
  }
  return parsed;
}

function optionalRate(options: ReadonlyMap<string, string>, name: string): number | null {
  const value = optionalPositiveNumber(options, name);
  if (value !== null && value > 1) {
    throw new BenchmarkConfigError(`--${name} must be at most 1`);
  }
  return value;
}

function optionalDuration(options: ReadonlyMap<string, string>, name: string): number | null {
  return options.has(name) ? parseDuration(requiredOption(options, name)) : null;
}

function positiveSafeNumber(value: number, description: string): number {
  if (!Number.isFinite(value) || !Number.isSafeInteger(value) || value <= 0) {
    throw new BenchmarkConfigError(`Invalid ${description}; expected a positive safe duration/size`);
  }
  return value;
}

function assertSqliteUrl(value: string): void {
  if (!value.startsWith("file:") || value.includes("?")) {
    throw new BenchmarkConfigError("Benchmark database must be a SQLite file: URL without query parameters");
  }
}

function validateTarget(value: string, allowlist: string | undefined): void {
  let target: URL;
  try {
    target = new URL(value);
  } catch {
    throw new BenchmarkConfigError("--target must be an absolute HTTP(S) URL");
  }
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password || target.search || target.hash || target.pathname !== "/") {
    throw new BenchmarkConfigError("Target must be an HTTP(S) origin without credentials, path, query, or fragment");
  }
  const hostPort = `${target.hostname}${target.port ? `:${target.port}` : ""}`;
  const local = ["localhost", "127.0.0.1", "::1", "app"].includes(target.hostname);
  const allowed = allowlist?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
  if (!local && !allowed.includes(hostPort) && !allowed.includes(target.hostname)) {
    throw new BenchmarkConfigError(`Target host '${hostPort}' is not allowed; configure BENCHMARK_TARGET_ALLOWLIST`);
  }
}
