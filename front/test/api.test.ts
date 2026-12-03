import { describe, expect, it, vi, type Mock } from "vitest";
import { getScan, submitScan } from "../src/client";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(response: Response): Mock<typeof fetch> {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("scan API", () => {
  it("submits the repository URL as JSON with the caller's abort signal", async () => {
    const fetchMock = mockFetch(jsonResponse({ scanId: "scan-1", status: "Queued" }));
    const controller = new AbortController();

    await expect(submitScan("https://github.com/owner/repository", controller.signal)).resolves.toEqual({
      scanId: "scan-1",
      status: "Queued",
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repositoryUrl: "https://github.com/owner/repository" }),
      signal: expect.any(AbortSignal),
    });
  });

  it("keeps the legacy status URL when no page is requested", async () => {
    const responseBody = { scanId: "scan/ one", status: "Scanning" };
    const fetchMock = mockFetch(jsonResponse(responseBody));
    const controller = new AbortController();

    await expect(getScan("scan/ one", controller.signal)).resolves.toEqual(responseBody);
    expect(fetchMock).toHaveBeenCalledWith("/api/scan/scan%2F%20one", { signal: expect.any(AbortSignal) });
  });

  it("adds limit and cursor parameters and parses a finished finding page", async () => {
    const responseBody = {
      scanId: "scan-1",
      status: "Finished",
      criticalVulnerabilities: [{
        VulnerabilityID: "CVE-1",
        PkgName: "package",
        InstalledVersion: "1.0.0",
        FixedVersion: null,
        Title: "Critical issue",
        Severity: "CRITICAL",
      }],
      nextCursor: "41",
    };
    const fetchMock = mockFetch(jsonResponse(responseBody));
    const controller = new AbortController();

    await expect(getScan("scan-1", controller.signal, { limit: 200, cursor: "40" })).resolves.toEqual(responseBody);
    expect(fetchMock).toHaveBeenCalledWith("/api/scan/scan-1?limit=200&cursor=40", { signal: expect.any(AbortSignal) });
  });

  it("surfaces an API error message and HTTP status", async () => {
    mockFetch(jsonResponse({ error: "Repository URL is invalid" }, 400));
    const controller = new AbortController();

    await expect(submitScan("not-a-repository", controller.signal)).rejects.toMatchObject({
      name: "HttpError",
      message: "Repository URL is invalid",
      status: 400,
    });
  });

  it("falls back to the HTTP status when an error response has no JSON message", async () => {
    mockFetch(new Response("unavailable", { status: 503 }));
    const controller = new AbortController();

    await expect(getScan("scan-1", controller.signal)).rejects.toMatchObject({
      name: "HttpError",
      message: "Request failed with HTTP 503",
      status: 503,
    });
  });

  it("rejects invalid JSON in a successful response", async () => {
    mockFetch(new Response("<html>not JSON</html>", { status: 200 }));
    const controller = new AbortController();

    await expect(getScan("scan-1", controller.signal)).rejects.toMatchObject({
      name: "ResponseValidationError",
      message: "The server returned invalid JSON.",
    });
  });

  it("rejects an unknown scan status", async () => {
    mockFetch(jsonResponse({ scanId: "scan-1", status: "Done" }));
    const controller = new AbortController();

    await expect(getScan("scan-1", controller.signal)).rejects.toMatchObject({ name: "ResponseValidationError" });
  });

  it("rejects malformed vulnerability fields before returning UI state", async () => {
    mockFetch(jsonResponse({
      scanId: "scan-1",
      status: "Finished",
      criticalVulnerabilities: [{
        VulnerabilityID: "CVE-1",
        PkgName: "package",
        InstalledVersion: "1.0.0",
        FixedVersion: 42,
        Title: null,
        Severity: "CRITICAL",
      }],
    }));
    const controller = new AbortController();

    await expect(getScan("scan-1", controller.signal)).rejects.toMatchObject({ name: "ResponseValidationError" });
  });

  it("times out stalled requests without aborting the caller and cleans up timers", async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation((_input, init) => {
      requestSignal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(requestSignal?.reason);
        if (requestSignal?.aborted) abort();
        else requestSignal?.addEventListener("abort", abort, { once: true });
      });
    }));
    const controller = new AbortController();
    const pending = submitScan("https://github.com/owner/repository", controller.signal);
    const rejection = expect(pending).rejects.toMatchObject({ name: "RequestTimeoutError" });

    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;
    expect(requestSignal?.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves explicit caller cancellation and removes the request deadline", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation((_input, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(signal?.reason);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    })));
    const controller = new AbortController();
    const pending = getScan("scan-1", controller.signal, { limit: 200, cursor: "40" });
    const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });

    controller.abort();
    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("exposes a delta-seconds Retry-After delay for rate-limited responses", async () => {
    mockFetch(new Response(JSON.stringify({ error: "slow down" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "3" },
    }));
    const controller = new AbortController();

    await expect(getScan("scan-1", controller.signal)).rejects.toMatchObject({
      name: "HttpError",
      status: 429,
      retryAfterMs: 3000,
    });
  });

  it("parses an HTTP-date Retry-After delay relative to the current time", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    mockFetch(new Response(JSON.stringify({ error: "slow down" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "Thu, 01 Jan 2026 00:00:30 GMT" },
    }));
    const controller = new AbortController();

    await expect(getScan("scan-1", controller.signal)).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 30000,
    });
  });

  it("ignores an invalid Retry-After value", async () => {
    mockFetch(new Response(JSON.stringify({ error: "slow down" }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "not-a-date" },
    }));
    const controller = new AbortController();

    await expect(getScan("scan-1", controller.signal)).rejects.toMatchObject({
      status: 429,
      retryAfterMs: undefined,
    });
  });
});
