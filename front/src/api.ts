export interface CriticalVulnerability {
  VulnerabilityID: string;
  PkgName: string;
  InstalledVersion: string;
  FixedVersion: string | null;
  Title: string | null;
  Severity: "CRITICAL";
}

export interface ScanSubmission {
  scanId: string;
  status: "Queued";
}

export interface ScanPage {
  limit: number;
  cursor?: string;
}

export type ScanResponse =
  | { scanId: string; status: "Queued" | "Scanning" }
  | { scanId: string; status: "Failed"; errorCode?: string; error?: string }
  | {
      scanId: string;
      status: "Finished";
      criticalVulnerabilities: CriticalVulnerability[];
      nextCursor?: string;
    };

export class HttpError extends Error {
  readonly name = "HttpError";

  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class ResponseValidationError extends Error {
  readonly name = "ResponseValidationError";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(): never {
  throw new ResponseValidationError("The server returned an invalid scan response.");
}

function scanId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) invalidResponse();
  return value;
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") invalidResponse();
  return value;
}

function nullableString(value: unknown): string | null {
  if (value === null || typeof value === "string") return value;
  return invalidResponse();
}

function criticalVulnerability(value: unknown): CriticalVulnerability {
  if (!isRecord(value)) invalidResponse();
  if (
    typeof value.VulnerabilityID !== "string" ||
    typeof value.PkgName !== "string" ||
    typeof value.InstalledVersion !== "string" ||
    value.Severity !== "CRITICAL"
  ) {
    invalidResponse();
  }
  return {
    VulnerabilityID: value.VulnerabilityID,
    PkgName: value.PkgName,
    InstalledVersion: value.InstalledVersion,
    FixedVersion: nullableString(value.FixedVersion),
    Title: nullableString(value.Title),
    Severity: "CRITICAL",
  };
}

function parseSubmission(body: unknown): ScanSubmission {
  if (!isRecord(body) || body.status !== "Queued") invalidResponse();
  return { scanId: scanId(body.scanId), status: "Queued" };
}

function parseScanResponse(body: unknown): ScanResponse {
  if (!isRecord(body)) invalidResponse();
  const id = scanId(body.scanId);
  switch (body.status) {
    case "Queued":
    case "Scanning":
      return { scanId: id, status: body.status };
    case "Failed":
      return {
        scanId: id,
        status: "Failed",
        ...(body.errorCode !== undefined ? { errorCode: optionalString(body.errorCode) } : {}),
        ...(body.error !== undefined ? { error: optionalString(body.error) } : {}),
      };
    case "Finished": {
      if (!Array.isArray(body.criticalVulnerabilities)) invalidResponse();
      const nextCursor = optionalString(body.nextCursor);
      return {
        scanId: id,
        status: "Finished",
        criticalVulnerabilities: body.criticalVulnerabilities.map(criticalVulnerability),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      };
    }
    default:
      return invalidResponse();
  }
}

async function responseError(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => undefined);
  if (isRecord(body)) {
    const message = body.error;
    if (typeof message === "string" && message.length > 0) return message;
  }
  return `Request failed with HTTP ${response.status}`;
}

async function request<T>(
  input: string,
  init: RequestInit | undefined,
  parse: (body: unknown) => T,
): Promise<T> {
  const response = await fetch(input, init);
  if (!response.ok) throw new HttpError(await responseError(response), response.status);
  const body: unknown = await response
    .json()
    .catch(() => { throw new ResponseValidationError("The server returned invalid JSON."); });
  return parse(body);
}

export function submitScan(repositoryUrl: string, signal: AbortSignal): Promise<ScanSubmission> {
  return request("/api/scan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repositoryUrl }),
    signal,
  }, parseSubmission);
}

export function getScan(scanId: string, signal: AbortSignal, page?: ScanPage): Promise<ScanResponse> {
  const parameters = new URLSearchParams();
  if (page) {
    parameters.set("limit", String(page.limit));
    if (page.cursor) parameters.set("cursor", page.cursor);
  }
  const query = parameters.size === 0 ? "" : `?${parameters.toString()}`;
  return request(`/api/scan/${encodeURIComponent(scanId)}${query}`, { signal }, parseScanResponse);
}
