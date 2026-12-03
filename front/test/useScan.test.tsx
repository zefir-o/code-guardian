import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useScan } from "../src/useScan";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("useScan", () => {
  it("keeps the previous scan and its poll when a replacement is submitted", async () => {
    vi.useFakeTimers();
    let oldPollSignal: AbortSignal | null | undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockImplementationOnce((_input, init) => {
        oldPollSignal = init?.signal;
        return new Promise<Response>(() => {});
      })
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-2", status: "Queued" }));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useScan());

    await act(async () => {
      await result.current.startScan("https://github.com/owner/first");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(oldPollSignal).toBeInstanceOf(AbortSignal);

    await act(async () => {
      await result.current.startScan("https://github.com/owner/second");
    });

    expect(oldPollSignal?.aborted).toBe(false);
    expect(result.current.scans.map((entry) => entry.scan.scanId)).toEqual(["scan-2", "scan-1"]);
    expect(result.current.selectedScan).toEqual({ scanId: "scan-2", status: "Queued" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("polls every active scan independently", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-2", status: "Queued" }))
      .mockImplementation((input) => {
        if (String(input).includes("/scan-1")) {
          return Promise.resolve(jsonResponse({ scanId: "scan-1", status: "Finished", criticalVulnerabilities: [] }));
        }
        return Promise.resolve(jsonResponse({ scanId: "scan-2", status: "Scanning" }));
      });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useScan());

    await act(async () => {
      await result.current.startScan("https://github.com/owner/first");
      await result.current.startScan("https://github.com/owner/second");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/scan/scan-1?limit=200",
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/scan/scan-2?limit=200",
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(result.current.scans.map((entry) => entry.scan.status)).toEqual(["Scanning", "Finished"]);
  });

  it("times out a stalled poll and recovers through bounded retry without unmounting", async () => {
    vi.useFakeTimers();
    let pollAttempts = 0;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ scanId: "scan-1", status: "Queued" }))
      .mockImplementation((_input, init) => {
        pollAttempts += 1;
        if (pollAttempts === 2) {
          return Promise.resolve(jsonResponse({ scanId: "scan-1", status: "Finished", criticalVulnerabilities: [] }));
        }
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const abort = () => reject(signal?.reason);
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useScan());

    await act(async () => {
      await result.current.startScan("https://github.com/owner/repository");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollAttempts).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(result.current.requestError).toMatch(/timed out.*Retrying in 2 seconds/);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollAttempts).toBe(2);
    expect(result.current.selectedScan?.status).toBe("Finished");
    expect(result.current.requestError).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
