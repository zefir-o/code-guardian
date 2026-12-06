import {
  DEFAULT_REPOSITORY_URL_PATTERNS,
  RepositoryUrlPolicy,
} from "../domain/repository-url.js";
import { sanitizeUrlForLog } from "../service/url-sanitizer.js";

export type TrivyMode = "local" | "server";

export interface AppConfig {
  port: number;
  apiToken?: string;
  scanWorkers: number;
  apiConcurrency: number;
  apiMaxPendingSubmissions: number;
  apiMaxQueuedJobs: number;
  cloneTimeoutMs: number;
  cloneMaxBytes: number;
  cloneMaxEntries: number;
  trivyTimeoutMs: number;
  shutdownTimeoutMs: number;
  reportMaxVulnerabilityBytes: number;
  repositoryUrlPatterns: string[];
  trivyMode: TrivyMode;
  trivyServers: string[];
  trivyToken?: string;
  logLevel: string;
}

const LOG_LEVELS = new Set(["fatal", "error", "warn", "info", "debug", "trace", "silent"]);

function parseInteger(
  value: string | undefined,
  name: string,
  defaultValue: number,
  minimum: number,
  maximum: number,
  errors: string[],
): number {
  if (value === undefined || value.trim() === "") {
    return defaultValue;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    errors.push(`${name} must be an integer between ${minimum} and ${maximum}`);
    return defaultValue;
  }
  return parsed;
}

function parseServers(value: string | undefined, errors: string[]): string[] {
  if (value === undefined || value.trim() === "") {
    return [];
  }

  const servers = value.split(",").map((entry) => entry.trim()).filter(Boolean);
  for (const server of servers) {
    try {
      const url = new URL(server);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        errors.push(`TRIVY_SERVERS entry must use http or https: ${sanitizeUrlForLog(server)}`);
      }
    } catch {
      errors.push(`TRIVY_SERVERS entry is not a valid URL: ${sanitizeUrlForLog(server)}`);
    }
  }
  return [...new Set(servers)];
}

function parseRepositoryUrlPatterns(value: string | undefined): string[] {
  if (value === undefined || value.trim() === "") return [...DEFAULT_REPOSITORY_URL_PATTERNS];
  return [...new Set(value.split(",").map((entry) => entry.trim()).filter(Boolean))];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const errors: string[] = [];
  const port = parseInteger(env.PORT, "PORT", 3000, 1, 65535, errors);
  const scanWorkers = parseInteger(env.SCAN_WORKERS, "SCAN_WORKERS", 2, 1, 64, errors);
  const apiConcurrency = parseInteger(env.API_CONCURRENCY, "API_CONCURRENCY", 16, 1, 1_024, errors);
  const apiMaxPendingSubmissions = parseInteger(
    env.API_MAX_PENDING_SUBMISSIONS,
    "API_MAX_PENDING_SUBMISSIONS",
    1_024,
    1,
    1_000_000,
    errors,
  );
  const apiMaxQueuedJobs = parseInteger(
    env.API_MAX_QUEUED_JOBS,
    "API_MAX_QUEUED_JOBS",
    100_000,
    1,
    1_000_000,
    errors,
  );
  const cloneTimeoutMs = parseInteger(
    env.CLONE_TIMEOUT_MS,
    "CLONE_TIMEOUT_MS",
    300_000,
    1_000,
    86_400_000,
    errors,
  );
  const cloneMaxBytes = parseInteger(
    env.CLONE_MAX_BYTES,
    "CLONE_MAX_BYTES",
    1024 ** 3,
    1024 ** 2,
    1024 ** 4,
    errors,
  );
  const cloneMaxEntries = parseInteger(
    env.CLONE_MAX_ENTRIES,
    "CLONE_MAX_ENTRIES",
    1_000_000,
    1,
    100_000_000,
    errors,
  );
  const trivyTimeoutMs = parseInteger(
    env.TRIVY_TIMEOUT_MS,
    "TRIVY_TIMEOUT_MS",
    900_000,
    1_000,
    86_400_000,
    errors,
  );
  const shutdownTimeoutMs = parseInteger(
    env.SHUTDOWN_TIMEOUT_MS,
    "SHUTDOWN_TIMEOUT_MS",
    30_000,
    1,
    600_000,
    errors,
  );
  const reportMaxVulnerabilityBytes = parseInteger(
    env.REPORT_MAX_VULNERABILITY_BYTES,
    "REPORT_MAX_VULNERABILITY_BYTES",
    1024 ** 2,
    1,
    1024 ** 3,
    errors,
  );
  const repositoryUrlPatterns = parseRepositoryUrlPatterns(env.REPOSITORY_URL_PATTERNS);
  try {
    new RepositoryUrlPolicy(repositoryUrlPatterns);
  } catch (error) {
    errors.push(`REPOSITORY_URL_PATTERNS ${error instanceof Error ? error.message : String(error)}`);
  }
  const trivyMode = env.TRIVY_MODE ?? "local";
  if (trivyMode !== "local" && trivyMode !== "server") {
    errors.push('TRIVY_MODE must be either "local" or "server"');
  }
  const trivyServers = parseServers(env.TRIVY_SERVERS, errors);
  if (trivyMode === "server" && trivyServers.length === 0) {
    errors.push("TRIVY_SERVERS is required when TRIVY_MODE=server");
  }
  const logLevel = env.LOG_LEVEL ?? "info";
  if (!LOG_LEVELS.has(logLevel)) {
    errors.push(`LOG_LEVEL must be one of: ${[...LOG_LEVELS].join(", ")}`);
  }

  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }

  return {
    port,
    scanWorkers,
    apiConcurrency,
    apiMaxPendingSubmissions,
    apiMaxQueuedJobs,
    cloneTimeoutMs,
    cloneMaxBytes,
    cloneMaxEntries,
    trivyTimeoutMs,
    shutdownTimeoutMs,
    reportMaxVulnerabilityBytes,
    repositoryUrlPatterns,
    trivyMode: trivyMode as TrivyMode,
    trivyServers,
    logLevel,
    ...(env.API_TOKEN ? { apiToken: env.API_TOKEN } : {}),
    ...(env.TRIVY_TOKEN ? { trivyToken: env.TRIVY_TOKEN } : {}),
  };
}
