import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getScan, HttpError, submitScan } from "./client";
import { ResponseValidationError } from "./parse";
import type { ScanHistoryEntry } from "./types";

const POLL_INTERVAL_MS = 2000;
const RETRY_DELAYS_MS = [2000, 4000, 8000] as const;
const FINDING_PAGE_SIZE = 200;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "An unexpected error occurred";
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isRetryable(error: unknown): boolean {
  if (error instanceof ResponseValidationError) return false;
  if (error instanceof HttpError) {
    return error.status === 404 || error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return true;
}

function withoutKey<T>(values: Record<string, T>, key: string): Record<string, T> {
  if (!(key in values)) return values;
  const next = { ...values };
  delete next[key];
  return next;
}

function waitForPoll(delay: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, delay);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function useScan() {
  const [scans, setScans] = useState<ScanHistoryEntry[]>([]);
  const [selectedScanId, setSelectedScanId] = useState<string | null>(null);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [statusErrors, setStatusErrors] = useState<Record<string, string>>({});
  const [findingError, setFindingError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retryRequired, setRetryRequired] = useState<Record<string, boolean>>({});
  const [retryAttempts, setRetryAttempts] = useState<Record<string, number>>({});
  const submissionController = useRef<AbortController | null>(null);
  const findingController = useRef<AbortController | null>(null);
  const pollingControllers = useRef(new Map<string, AbortController>());

  const selectedScan = useMemo(
    () => scans.find((entry) => entry.scan.scanId === selectedScanId)?.scan ?? null,
    [scans, selectedScanId],
  );

  const pollScan = useCallback(async (scanId: string, controller: AbortController) => {
    let retryCount = 0;
    let delay = POLL_INTERVAL_MS;

    try {
      while (!controller.signal.aborted) {
        if (!await waitForPoll(delay, controller.signal)) return;
        delay = POLL_INTERVAL_MS;

        try {
          const nextScan = await getScan(scanId, controller.signal, { limit: FINDING_PAGE_SIZE });
          if (controller.signal.aborted) return;
          setStatusErrors((current) => withoutKey(current, scanId));
          setRetryRequired((current) => withoutKey(current, scanId));
          setScans((current) => current.map((entry) => (
            entry.scan.scanId === scanId ? { ...entry, scan: nextScan } : entry
          )));
          retryCount = 0;
          if (nextScan.status === "Finished" || nextScan.status === "Failed") return;
        } catch (error) {
          if (controller.signal.aborted || isAbortError(error)) return;
          const retryDelay = RETRY_DELAYS_MS[retryCount];
          if (retryDelay !== undefined && isRetryable(error)) {
            retryCount += 1;
            const retryAfterMs = error instanceof HttpError && error.status === 429
              ? error.retryAfterMs
              : undefined;
            delay = retryAfterMs === undefined ? retryDelay : Math.max(retryDelay, retryAfterMs);
            setStatusErrors((current) => ({
              ...current,
              [scanId]: `Status update failed: ${errorMessage(error)} Retrying in ${delay / 1000} seconds.`,
            }));
          } else {
            setStatusErrors((current) => ({
              ...current,
              [scanId]: `Status update failed: ${errorMessage(error)}`,
            }));
            setRetryRequired((current) => ({ ...current, [scanId]: true }));
            return;
          }
        }
      }
    } finally {
      if (pollingControllers.current.get(scanId) === controller) {
        pollingControllers.current.delete(scanId);
      }
    }
  }, []);

  useEffect(() => {
    for (const entry of scans) {
      const scan = entry.scan;
      if (scan.status === "Finished" || scan.status === "Failed") continue;
      if (pollingControllers.current.has(scan.scanId)) continue;
      const controller = new AbortController();
      pollingControllers.current.set(scan.scanId, controller);
      void pollScan(scan.scanId, controller);
    }
  }, [scans, retryAttempts, pollScan]);

  useEffect(() => {
    const controllers = pollingControllers.current;
    return () => {
      submissionController.current?.abort();
      findingController.current?.abort();
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
    };
  }, []);

  const selectScan = useCallback((scanId: string) => {
    findingController.current?.abort();
    findingController.current = null;
    setSelectedScanId(scanId);
    setSubmissionError(null);
    setFindingError(null);
    setLoadingMore(false);
  }, []);

  const startScan = useCallback(async (repositoryUrl: string) => {
    const normalizedUrl = repositoryUrl.trim();
    if (!normalizedUrl) return;

    submissionController.current?.abort();
    findingController.current?.abort();
    findingController.current = null;
    const controller = new AbortController();
    submissionController.current = controller;
    setSubmitting(true);
    setSubmissionError(null);
    setFindingError(null);
    setLoadingMore(false);

    try {
      const submission = await submitScan(normalizedUrl, controller.signal);
      if (submissionController.current === controller) {
        setScans((current) => [
          { repositoryUrl: normalizedUrl, scan: submission },
          ...current.filter((entry) => entry.scan.scanId !== submission.scanId),
        ]);
        selectScan(submission.scanId);
        setStatusErrors((current) => withoutKey(current, submission.scanId));
        setRetryRequired((current) => withoutKey(current, submission.scanId));
      }
    } catch (error) {
      if (submissionController.current === controller && !isAbortError(error)) {
        setSubmissionError(`Could not start scan: ${errorMessage(error)}`);
      }
    } finally {
      if (submissionController.current === controller) {
        submissionController.current = null;
        setSubmitting(false);
      }
    }
  }, [selectScan]);

  const loadMoreFindings = useCallback(async () => {
    if (selectedScan?.status !== "Finished" || !selectedScan.nextCursor || findingController.current) return;

    const scanId = selectedScan.scanId;
    const cursor = selectedScan.nextCursor;
    const controller = new AbortController();
    findingController.current = controller;
    setLoadingMore(true);
    setFindingError(null);

    try {
      const nextPage = await getScan(scanId, controller.signal, { limit: FINDING_PAGE_SIZE, cursor });
      if (nextPage.status !== "Finished") {
        throw new ResponseValidationError("The server returned an invalid finding page.");
      }
      if (findingController.current === controller) {
        setScans((current) => current.map((entry) => {
          const scan = entry.scan;
          if (scan.scanId !== scanId || scan.status !== "Finished" || scan.nextCursor !== cursor) {
            return entry;
          }
          return {
            ...entry,
            scan: {
              ...scan,
              criticalVulnerabilities: [...scan.criticalVulnerabilities, ...nextPage.criticalVulnerabilities],
              nextCursor: nextPage.nextCursor,
            },
          };
        }));
      }
    } catch (error) {
      if (findingController.current === controller && !isAbortError(error)) {
        setFindingError(`Could not load more findings: ${errorMessage(error)}`);
      }
    } finally {
      if (findingController.current === controller) {
        findingController.current = null;
        setLoadingMore(false);
      }
    }
  }, [selectedScan]);

  const retryScan = useCallback(() => {
    if (!selectedScanId) return;
    setStatusErrors((current) => withoutKey(current, selectedScanId));
    setRetryRequired((current) => withoutKey(current, selectedScanId));
    setRetryAttempts((current) => ({
      ...current,
      [selectedScanId]: (current[selectedScanId] ?? 0) + 1,
    }));
  }, [selectedScanId]);

  const pollingPaused = selectedScanId ? retryRequired[selectedScanId] ?? false : false;

  return {
    scans,
    selectedScan,
    requestError: submissionError ?? (selectedScanId ? statusErrors[selectedScanId] ?? null : null),
    findingError,
    submitting,
    loadingMore,
    pollingPaused,
    canRetry: !submissionError && pollingPaused,
    startScan,
    selectScan,
    retryScan,
    loadMoreFindings,
  };
}
