import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export type ProvenanceStatus = "available" | "unavailable";

export interface TrivyDatabaseProvenance {
  readonly status: ProvenanceStatus;
  readonly version?: string;
  readonly updatedAt?: string;
  readonly nextUpdate?: string;
  readonly downloadedAt?: string;
  readonly error?: string;
}

export interface TrivyClientProvenance {
  readonly status: ProvenanceStatus;
  readonly version?: string;
  readonly vulnerabilityDb: TrivyDatabaseProvenance;
  readonly javaDb: TrivyDatabaseProvenance;
  readonly error?: string;
}

export interface TrivyServerProvenance {
  readonly server: number;
  readonly origin?: string;
  readonly status: ProvenanceStatus;
  readonly vulnerabilityDb?: TrivyDatabaseProvenance;
  readonly javaDb?: TrivyDatabaseProvenance;
  readonly error?: string;
}

export interface TrivyProvenance {
  readonly mode: "local" | "server";
  readonly client: TrivyClientProvenance;
  readonly servers: readonly TrivyServerProvenance[];
}

export interface TrivyProvenanceDependencies {
  readonly readVersion: () => string;
  readonly fetch: (input: URL, init: RequestInit) => Promise<Response>;
}

const DATABASE_FIELDS = {
  Version: "version",
  UpdatedAt: "updatedAt",
  NextUpdate: "nextUpdate",
  DownloadedAt: "downloadedAt",
} as const;

type DatabaseField = (typeof DATABASE_FIELDS)[keyof typeof DATABASE_FIELDS];

function unavailableDatabase(error: string): TrivyDatabaseProvenance {
  return { status: "unavailable", error };
}

function databaseFromUnknown(value: unknown, missingError: string): TrivyDatabaseProvenance {
  if (typeof value !== "object" || value === null) return unavailableDatabase(missingError);
  const fields: Partial<Record<DatabaseField, string>> = {};
  for (const [source, target] of Object.entries(DATABASE_FIELDS) as Array<[keyof typeof DATABASE_FIELDS, DatabaseField]>) {
    const field = Reflect.get(value, source);
    if (typeof field === "string" && field !== "") fields[target] = field;
    if (source === "Version" && typeof field === "number" && Number.isFinite(field)) fields[target] = String(field);
  }
  return Object.keys(fields).length === 0
    ? unavailableDatabase(missingError)
    : { status: "available", ...fields };
}

function parsedDatabase(
  fields: Partial<Record<DatabaseField, string>>,
  missingError: string,
): TrivyDatabaseProvenance {
  return Object.keys(fields).length === 0
    ? unavailableDatabase(missingError)
    : { status: "available", ...fields };
}

export function parseTrivyVersionOutput(output: string): TrivyClientProvenance {
  let version: string | undefined;
  let section: "vulnerabilityDb" | "javaDb" | undefined;
  const values: Record<"vulnerabilityDb" | "javaDb", Partial<Record<DatabaseField, string>>> = {
    vulnerabilityDb: {},
    javaDb: {},
  };

  for (const line of output.split(/\r?\n/)) {
    const clientVersion = /^Version:\s*(\S+)\s*$/.exec(line);
    if (clientVersion?.[1]) {
      version = clientVersion[1];
      section = undefined;
      continue;
    }
    if (line === "Vulnerability DB:") {
      section = "vulnerabilityDb";
      continue;
    }
    if (line === "Java DB:") {
      section = "javaDb";
      continue;
    }
    const field = /^\s+(Version|UpdatedAt|NextUpdate|DownloadedAt):\s*(.+?)\s*$/.exec(line);
    if (section && field?.[1] && field[2]) {
      values[section][DATABASE_FIELDS[field[1] as keyof typeof DATABASE_FIELDS]] = field[2];
    }
  }

  const vulnerabilityDb = parsedDatabase(values.vulnerabilityDb, "Vulnerability DB metadata is missing from trivy --version output");
  const javaDb = parsedDatabase(values.javaDb, "Java DB metadata is missing from trivy --version output");
  if (!version) {
    return {
      status: "unavailable",
      vulnerabilityDb,
      javaDb,
      error: "Client version is missing from trivy --version output",
    };
  }
  return { status: "available", version, vulnerabilityDb, javaDb };
}

function sanitizedError(error: unknown, token?: string): string {
  let message = error instanceof Error ? error.message : String(error);
  if (token) message = message.replaceAll(token, "[redacted]");
  return message.slice(0, 500);
}

async function serverProvenance(
  value: string,
  index: number,
  token: string | undefined,
  dependencies: TrivyProvenanceDependencies,
): Promise<TrivyServerProvenance> {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    return { server: index + 1, status: "unavailable", error: sanitizedError(error, token) };
  }
  const origin = url.origin;
  try {
    const endpoint = new URL(`${url.pathname.replace(/\/+$/, "")}/version`, url);
    const headers = token ? { authorization: `Bearer ${token}` } : undefined;
    const response = await dependencies.fetch(endpoint, {
      ...(headers ? { headers } : {}),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Trivy server /version returned HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) throw new Error("Trivy server /version returned a non-object response");
    return {
      server: index + 1,
      origin,
      status: "available",
      vulnerabilityDb: databaseFromUnknown(
        Reflect.get(body, "VulnerabilityDB"),
        "VulnerabilityDB metadata is missing from the server response",
      ),
      ...(Reflect.has(body, "JavaDB")
        ? { javaDb: databaseFromUnknown(Reflect.get(body, "JavaDB"), "JavaDB metadata is empty") }
        : {}),
    };
  } catch (error) {
    return { server: index + 1, origin, status: "unavailable", error: sanitizedError(error, token) };
  }
}

export async function collectTrivyProvenance(
  env: NodeJS.ProcessEnv = process.env,
  dependencies: TrivyProvenanceDependencies = {
    readVersion: () => execFileSync("trivy", ["--version"], { encoding: "utf8" }),
    fetch: (input, init) => fetch(input, init),
  },
): Promise<TrivyProvenance> {
  let client: TrivyClientProvenance;
  try {
    client = parseTrivyVersionOutput(dependencies.readVersion());
  } catch (error) {
    client = {
      status: "unavailable",
      vulnerabilityDb: unavailableDatabase("Client version could not be collected"),
      javaDb: unavailableDatabase("Client version could not be collected"),
      error: sanitizedError(error, env.TRIVY_TOKEN),
    };
  }

  const mode = env.TRIVY_MODE === "server" ? "server" : "local";
  const servers = mode === "server"
    ? (env.TRIVY_SERVERS ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)
    : [];
  return {
    mode,
    client,
    servers: await Promise.all(servers.map((server, index) => serverProvenance(server, index, env.TRIVY_TOKEN, dependencies))),
  };
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  const provenance = await collectTrivyProvenance();
  process.stdout.write(JSON.stringify(provenance));
}
