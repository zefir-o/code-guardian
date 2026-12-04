import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi, type Mock } from "vitest";
import App from "../src/App";
import type { CriticalVulnerability } from "../src/types";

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

function finding(id: string): CriticalVulnerability {
  return {
    VulnerabilityID: id,
    PkgName: `package-${id}`,
    InstalledVersion: "1.0.0",
    FixedVersion: "1.0.1",
    Title: `Issue ${id}`,
    Severity: "CRITICAL",
  };
}

function finished(criticalVulnerabilities: CriticalVulnerability[], nextCursor?: string) {
  return jsonResponse({
    scanId: "scan-1",
    status: "Finished",
    criticalVulnerabilities,
    ...(nextCursor ? { nextCursor } : {}),
  });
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

    expect(screen.getByText("scan-1", { selector: ".scan-id code" })).toBeInTheDocument();
    expect(screen.getByText("Queued", { selector: "[aria-live]" })).toHaveAttribute("aria-live", "polite");
    expect(screen.getByText("Checking for updates every two seconds.")).toHaveAttribute("aria-live", "polite");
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
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/scan/scan-1?limit=200",
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(screen.getByText("Scanning", { selector: "[aria-live]" })).toBeInTheDocument();
  });

  it("renders every loaded critical vulnerability and stops polling after Finished", async () => {
    vi.useFakeTimers();
    const first = finding("CVE-2026-0001");
    const second = { ...finding("CVE-2026-0002"), FixedVersion: null, Title: null };
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      finished([first, second]),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByText("Critical vulnerabilities (2)")).toBeInTheDocument();
    for (const value of [
      "CVE-2026-0001",
      "package-CVE-2026-0001",
      "Issue CVE-2026-0001",
      "CVE-2026-0002",
      "package-CVE-2026-0002",
    ]) {
      expect(screen.getByText(value)).toBeInTheDocument();
    }
    expect(screen.getAllByText("1.0.0")).toHaveLength(2);
    expect(screen.getAllByText("CRITICAL")).toHaveLength(2);
    expect(screen.getAllByText("—")).toHaveLength(2);
    const findingsTable = screen.getByRole("table", { name: "Critical vulnerabilities (2)" });
    expect(within(findingsTable).getAllByRole("row")).toHaveLength(3);

    await advanceTime(10000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("loads and appends the next finding page with Show more", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      finished([finding("CVE-1")], "41"),
      finished([finding("CVE-2")]),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flushRequests();

    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "/api/scan/scan-1?limit=200&cursor=41",
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(screen.getByText("CVE-1")).toBeInTheDocument();
    expect(screen.getByText("CVE-2")).toBeInTheDocument();
    expect(screen.getByText("Critical vulnerabilities (2)")).toBeInTheDocument();
    const findingsTable = screen.getByRole("table", { name: "Critical vulnerabilities (2)" });
    expect(findingsTable.closest("[aria-live]")).toBeNull();
    expect(screen.getByText("Finished", { selector: "[aria-live]" })).toHaveAttribute("aria-live", "polite");
    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("retains loaded findings when a later page fails", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      finished([finding("CVE-1")], "41"),
      jsonResponse({ error: "storage unavailable" }, 503),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flushRequests();

    expect(screen.getByText("CVE-1")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load more findings: storage unavailable");
    expect(screen.getByRole("button", { name: "Show more" })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("shows an empty-results message and stops polling", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      finished([]),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByText("No critical vulnerabilities found.")).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: /Critical vulnerabilities/ })).not.toBeInTheDocument();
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

  it("retries a transient failure after two seconds and resumes normal polling", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockRejectedValueOnce(new Error("Network offline"))
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Scanning" }))
      .mockResolvedValueOnce(finished([]));
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByRole("alert")).toHaveTextContent("Status update failed: Network offline Retrying in 2 seconds.");
    await advanceTime(1999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advanceTime(1);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Scanning", { selector: "[aria-live]" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await advanceTime(2000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(screen.getByText("Finished", { selector: "[aria-live]" })).toBeInTheDocument();
  });

  it("stops immediately after a non-retryable HTTP error", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      jsonResponse({ error: "unauthorized" }, 401),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByRole("alert")).toHaveTextContent("Status update failed: unauthorized");
    await advanceTime(20000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("offers a manual retry for the same scan after bounded backoff stops", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      jsonResponse({ error: "scan not found" }, 404),
      jsonResponse({ error: "scan not found" }, 404),
      jsonResponse({ error: "scan not found" }, 404),
      jsonResponse({ error: "scan not found" }, 404),
      finished([]),
    );
    render(<App />);
    submitRepository();
    await flushRequests();

    await advanceTime(2000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advanceTime(2000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await advanceTime(4000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await advanceTime(8000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(screen.getByRole("alert")).toHaveTextContent("Status update failed: scan not found");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Retrying");
    expect(screen.getByText("Automatic status updates are paused. Use Retry to check for updates manually."))
      .toHaveAttribute("aria-live", "polite");
    expect(screen.queryByText("Checking for updates every two seconds.")).not.toBeInTheDocument();

    await advanceTime(20000);
    expect(fetchMock).toHaveBeenCalledTimes(5);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.getByText("Checking for updates every two seconds.")).toBeInTheDocument();
    expect(screen.queryByText(/Automatic status updates are paused/)).not.toBeInTheDocument();
    await advanceTime(1999);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    await advanceTime(1);

    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(fetchMock).toHaveBeenNthCalledWith(
      6,
      "/api/scan/scan-1?limit=200",
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(screen.getByText("Finished", { selector: "[aria-live]" })).toBeInTheDocument();
  });

  it("does not retry a malformed successful response", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      jsonResponse({ scanId: "scan-1", status: "Unknown" }),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByRole("alert")).toHaveTextContent("Status update failed: The server returned an invalid scan response.");
    await advanceTime(20000);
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

  it("aborts an in-flight finding page request when unmounted", async () => {
    vi.useFakeTimers();
    let pageSignal: AbortSignal | null | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockResolvedValueOnce(finished([finding("CVE-1")], "41"))
      .mockImplementation((_input, init) => {
        pageSignal = init?.signal;
        return new Promise<Response>(() => {});
      });
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));

    expect(pageSignal).toBeInstanceOf(AbortSignal);
    unmount();
    expect(pageSignal?.aborted).toBe(true);
  });

  it("keeps a selectable session history with findings below the scan table", async () => {
    vi.useFakeTimers();
    const first = finding("CVE-1");
    const second = finding("CVE-2");
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      finished([first]),
      jsonResponse({ scanId: "scan-2", status: "Queued" }),
      jsonResponse({ scanId: "scan-2", status: "Finished", criticalVulnerabilities: [second] }),
    );
    render(<App />);
    submitRepository("https://github.com/owner/first");
    await flushRequests();
    await advanceTime(2000);

    submitRepository("https://github.com/owner/second");
    await flushRequests();

    const history = screen.getByRole("table", { name: "Scans this session" });
    expect(within(history).getByText("https://github.com/owner/first")).toBeInTheDocument();
    expect(within(history).getByText("https://github.com/owner/second")).toBeInTheDocument();
    expect(within(history).getAllByRole("button", { name: /View scan/ })).toHaveLength(2);
    expect(within(history).getAllByRole("row")).toHaveLength(3);
    expect(screen.getByText("scan-2", { selector: ".scan-id code" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "View scan scan-1" }));
    expect(screen.getByText("CVE-1")).toBeInTheDocument();
    expect(screen.queryByText("CVE-2")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Critical vulnerabilities (1)" })).not.toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "View scan scan-2" }));
    expect(screen.queryByText("CVE-1")).not.toBeInTheDocument();
    expect(screen.getByText("Queued", { selector: "[aria-live]" })).toBeInTheDocument();

    await advanceTime(2000);
    expect(screen.getByText("CVE-2")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("keeps a submission error when an older scan polls successfully", async () => {
    vi.useFakeTimers();
    let resolvePoll: ((response: Response) => void) | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolvePoll = resolve;
      }))
      .mockResolvedValueOnce(jsonResponse({ error: "Repository URL is invalid" }, 400));
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    submitRepository("https://github.com/owner/first");
    await flushRequests();
    await advanceTime(2000);

    submitRepository("https://github.com/owner/invalid");
    await flushRequests();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not start scan: Repository URL is invalid");

    await act(async () => {
      resolvePoll!(jsonResponse({ scanId: "scan-1", status: "Scanning" }));
      await Promise.resolve();
    });

    expect(screen.getByRole("alert")).toHaveTextContent("Could not start scan: Repository URL is invalid");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not offer polling Retry while a submission error is displayed", async () => {
    vi.useFakeTimers();
    mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      jsonResponse({ error: "unauthorized" }, 401),
      jsonResponse({ error: "Repository URL is invalid" }, 400),
    );
    render(<App />);
    submitRepository("https://github.com/owner/first");
    await flushRequests();
    await advanceTime(2000);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();

    submitRepository("https://github.com/owner/invalid");
    await flushRequests();

    expect(screen.getByRole("alert")).toHaveTextContent("Could not start scan: Repository URL is invalid");
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("cancels pagination started during submission when the new scan is selected", async () => {
    vi.useFakeTimers();
    let resolveSubmission: ((response: Response) => void) | undefined;
    let pageSignal: AbortSignal | null | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockResolvedValueOnce(finished([finding("CVE-1")], "41"))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolveSubmission = resolve;
      }))
      .mockImplementationOnce((_input, init) => new Promise<Response>((_resolve, reject) => {
        pageSignal = init?.signal;
        const abort = () => reject(pageSignal?.reason);
        if (pageSignal?.aborted) abort();
        else pageSignal?.addEventListener("abort", abort, { once: true });
      }))
      .mockResolvedValueOnce(jsonResponse({
        scanId: "scan-2",
        status: "Finished",
        criticalVulnerabilities: [],
        nextCursor: "scan-2-cursor",
      }));
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    submitRepository("https://github.com/owner/first");
    await flushRequests();
    await advanceTime(2000);

    submitRepository("https://github.com/owner/second");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(pageSignal).toBeInstanceOf(AbortSignal);

    await act(async () => {
      resolveSubmission!(jsonResponse({ scanId: "scan-2", status: "Queued" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(pageSignal?.aborted).toBe(true);
    expect(screen.getByText("scan-2", { selector: ".scan-id code" })).toBeInTheDocument();

    await advanceTime(2000);
    expect(screen.queryByText(/Could not load more findings/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show more" })).toBeEnabled();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("automatically retries a 408 status response after bounded backoff", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(
      jsonResponse({ scanId: "scan-1", status: "Queued" }),
      jsonResponse({ error: "request timeout" }, 408),
      finished([]),
    );
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByRole("alert")).toHaveTextContent("Status update failed: request timeout Retrying in 2 seconds.");
    await advanceTime(1999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advanceTime(1);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByText("Finished", { selector: "[aria-live]" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("honors Retry-After for 429 without overlapping status requests", async () => {
    vi.useFakeTimers();
    let resolveRetriedPoll: ((response: Response) => void) | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "slow down" }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "5" },
      }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolveRetriedPoll = resolve;
      }));
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    expect(screen.getByRole("alert")).toHaveTextContent("Status update failed: slow down Retrying in 5 seconds.");
    await advanceTime(4999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advanceTime(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await advanceTime(4000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await act(async () => {
      resolveRetriedPoll!(finished([]));
      await Promise.resolve();
    });
    expect(screen.getByText("Finished", { selector: "[aria-live]" })).toBeInTheDocument();

    await advanceTime(10000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("announces pagination and focuses results after a user-requested final page", async () => {
    vi.useFakeTimers();
    let resolvePage: ((response: Response) => void) | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockResolvedValueOnce(finished([finding("CVE-1")], "41"))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolvePage = resolve;
      }));
    vi.stubGlobal("fetch", fetchMock);
    render(<App />);
    submitRepository();
    await flushRequests();
    await advanceTime(2000);

    const initialHeading = screen.getByRole("heading", { name: "Critical vulnerabilities (1)" });
    const paginationStatus = screen.getByRole("status");
    expect(initialHeading).not.toHaveFocus();
    expect(paginationStatus).toBeEmptyDOMElement();
    expect(paginationStatus).toHaveAttribute("aria-live", "polite");

    const showMore = screen.getByRole("button", { name: "Show more" });
    showMore.focus();
    fireEvent.click(showMore);
    expect(paginationStatus).toHaveTextContent("Loading more findings…");
    expect(showMore).toBeDisabled();

    await act(async () => {
      resolvePage!(finished([finding("CVE-2")]));
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Critical vulnerabilities (2)" })).toHaveFocus();
    expect(paginationStatus).toHaveTextContent("All findings loaded. Showing 2 critical vulnerabilities.");
  });
});
