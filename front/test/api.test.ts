import { describe, expect, it, vi, type Mock } from "vitest";
import { getScan, submitScan } from "../src/api";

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

  it("requests a scan by its encoded ID and parses the response", async () => {
    const responseBody = { scanId: "scan/ one", status: "Scanning" };
    const fetchMock = mockFetch(jsonResponse(responseBody));
    const controller = new AbortController();

    await expect(getScan("scan/ one", controller.signal)).resolves.toEqual(responseBody);
    expect(fetchMock).toHaveBeenCalledWith("/api/scan/scan%2F%20one", { signal: controller.signal });
  });

  it("surfaces an API error message", async () => {
    mockFetch(jsonResponse({ error: "Repository URL is invalid" }, 400));
    const controller = new AbortController();

    await expect(submitScan("not-a-repository", controller.signal)).rejects.toThrow("Repository URL is invalid");
  });

  it("falls back to the HTTP status when an error response has no JSON message", async () => {
    mockFetch(new Response("unavailable", { status: 503 }));
    const controller = new AbortController();

    await expect(getScan("scan-1", controller.signal)).rejects.toThrow("Request failed with HTTP 503");
  });
});
