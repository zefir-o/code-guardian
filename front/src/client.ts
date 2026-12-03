import { isRecord, parseScanResponse, parseSubmission, ResponseValidationError } from "./parse";
import type { ScanPage, ScanResponse, ScanSubmission } from "./types";

const REQUEST_TIMEOUT_MS = 10_000;

export class HttpError extends Error {
  readonly name = "HttpError";

  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
    super(message);
  }
}

const MAX_RETRY_AFTER_MS = 2_147_483_647;

function retryAfterMilliseconds(response: Response): number | undefined {
  const value = response.headers.get("Retry-After")?.trim();
  if (!value) return undefined;

  let delay: number;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    if (!Number.isSafeInteger(seconds)) return undefined;
    delay = seconds * 1000;
  } else {
    const date = Date.parse(value);
    if (!Number.isFinite(date)) return undefined;
    delay = date - Date.now();
  }

  if (!Number.isFinite(delay)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, delay));
}

class RequestTimeoutError extends Error {
  readonly name = "RequestTimeoutError";

  constructor() {
    super(`The request timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds.`);
  }
}

async function responseError(response: Response, signal: AbortSignal): Promise<string> {
  const body: unknown = await response.json().catch(() => {
    if (signal.aborted) throw signal.reason;
    return undefined;
  });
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
  const callerSignal = init?.signal;
  const controller = new AbortController();
  const onAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) onAbort();
  else callerSignal?.addEventListener("abort", onAbort, { once: true });
  const timer = window.setTimeout(() => controller.abort(new RequestTimeoutError()), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    if (!response.ok) {
      throw new HttpError(
        await responseError(response, controller.signal),
        response.status,
        response.status === 429 ? retryAfterMilliseconds(response) : undefined,
      );
    }
    const body: unknown = await response
      .json()
      .catch(() => {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw new ResponseValidationError("The server returned invalid JSON.");
      });
    return parse(body);
  } finally {
    window.clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onAbort);
  }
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
