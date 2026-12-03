import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi, type Mock } from "vitest";
import App from "../src/App";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(...responses: Response[]): Mock<typeof fetch> {
  const fetchMock = vi.fn<typeof fetch>();
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function submitRepository(repositoryUrl = " https://github.com/owner/repository "): void {
  fireEvent.change(screen.getByLabelText("GitHub repository URL"), { target: { value: repositoryUrl } });
  fireEvent.click(screen.getByRole("button", { name: "Start" }));
}

async function flushRequests(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

async function advanceTime(milliseconds: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}

describe("App", () => {
  it("submits a trimmed URL, displays the scan ID, and polls after exactly two seconds", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      jsonResponse({ scanId: "scan-1", status: "Scanning" }),
    );
    render(<App />);

    submitRepository();
    await flushRequests();

    expect(screen.getByText("scan-1")).toBeInTheDocument();
    expect(screen.getByText("Queued")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/scan",
      expect.objectContaining({ body: JSON.stringify({ repositoryUrl: "https://github.com/owner/repository" }) }),
    );

    await advanceTime(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await advanceTime(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/scan/scan-1", expect.objectContaining({ signal: expect.anything() }));
    expect(screen.getByText("Scanning")).toBeInTheDocument();
  });

  it("renders every critical vulnerability and stops polling after Finished", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      jsonResponse({
        scanId: "scan-1",
        status: "Finished",
        criticalVulnerabilities: [
          {
            VulnerabilityID: "CVE-2026-0001",
            PkgName: "first-package",
            InstalledVersion: "1.0.0",
            FixedVersion: "1.0.1",
            Title: "First critical issue",
            Severity: "CRITICAL",
          },
          {
            VulnerabilityID: "CVE-2026-0002",
            PkgName: "second-package",
            InstalledVersion: "2.0.0",
            FixedVersion: null,
            Title: null,
            Severity: "CRITICAL",
          },
        ],
      }),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByText("Critical vulnerabilities (2)")).toBeInTheDocument();
    for (const value of [
      "CVE-2026-0001",
      "first-package",
      "1.0.0",
      "1.0.1",
      "First critical issue",
      "CVE-2026-0002",
      "second-package",
      "2.0.0",
    ]) {
      expect(screen.getByText(value)).toBeInTheDocument();
    }
    expect(screen.getAllByText("CRITICAL")).toHaveLength(2);
    expect(screen.getAllByText("—")).toHaveLength(2);
    expect(screen.getAllByRole("row")).toHaveLength(3);

    await advanceTime(10000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows an empty-results message and stops polling", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      jsonResponse({ scanId: "scan-1", status: "Finished", criticalVulnerabilities: [] }),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByText("No critical vulnerabilities found.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await advanceTime(10000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows the backend failure and stops polling after Failed", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      jsonResponse({ scanId: "scan-1", status: "Failed", error: "Trivy exited unsuccessfully", errorCode: "SCANNER_FAILED" }),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByRole("alert")).toHaveTextContent("Trivy exited unsuccessfully (SCANNER_FAILED)");
    await advanceTime(10000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows submission errors without starting polling", async () => {
    const fetchMock = mockFetch(jsonResponse({ error: "Repository URL is invalid" }, 400));
    render(<App />);

    submitRepository("https://github.com/owner/invalid");

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not start scan: Repository URL is invalid");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Scan status")).not.toBeInTheDocument();
  });

  it("shows status request errors and stops polling", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockRejectedValueOnce(new Error("Network offline"));
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByRole("alert")).toHaveTextContent("Status update failed: Network offline");
    await advanceTime(10000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("cancels a scheduled poll when unmounted", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(jsonResponse({ scanId: "scan-1", status: "Queued" }));
    const { unmount } = render(<App />);
    submitRepository();
    await flushRequests();

    unmount();
    await advanceTime(10000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts an in-flight poll and schedules no overlapping request when unmounted", async () => {
    vi.useFakeTimers();
    let pollSignal: AbortSignal | null | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockImplementation((_input, init) => {
        pollSignal = init?.signal;
        return new Promise<Response>(() => {});
      });
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    await advanceTime(10000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(pollSignal).toBeInstanceOf(AbortSignal);

    unmount();
    expect(pollSignal?.aborted).toBe(true);
  });
});
