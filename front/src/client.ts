import { isRecord, parseScanResponse, parseSubmission, ResponseValidationError } from "./parse";
import type { ScanPage, ScanResponse, ScanSubmission } from "./types";

export class HttpError extends Error {
  readonly name = "HttpError";

  constructor(message: string, readonly status: number) {
    super(message);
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
