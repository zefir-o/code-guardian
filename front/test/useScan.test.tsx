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
  it("aborts an old poll and preserves the replacement scan", async () => {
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

    expect(oldPollSignal?.aborted).toBe(true);
    expect(result.current.scan).toEqual({ scanId: "scan-2", status: "Queued" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
