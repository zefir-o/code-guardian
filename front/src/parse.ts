import type { CriticalVulnerability, ScanResponse, ScanSubmission } from "./types";

export class ResponseValidationError extends Error {
  readonly name = "ResponseValidationError";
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

export function parseSubmission(body: unknown): ScanSubmission {
  if (!isRecord(body) || body.status !== "Queued") invalidResponse();
  return { scanId: scanId(body.scanId), status: "Queued" };
}

export function parseScanResponse(body: unknown): ScanResponse {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
