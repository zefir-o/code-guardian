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
      signal: controller.signal,
    });
  });

  it("keeps the legacy status URL when no page is requested", async () => {
    const responseBody = { scanId: "scan/ one", status: "Scanning" };
    const fetchMock = mockFetch(jsonResponse(responseBody));
    const controller = new AbortController();

    await expect(getScan("scan/ one", controller.signal)).resolves.toEqual(responseBody);
    expect(fetchMock).toHaveBeenCalledWith("/api/scan/scan%2F%20one", { signal: controller.signal });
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
    expect(fetchMock).toHaveBeenCalledWith("/api/scan/scan-1?limit=200&cursor=40", { signal: controller.signal });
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
});
