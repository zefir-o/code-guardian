import { useCallback, useEffect, useRef, useState } from "react";
import { getScan, HttpError, submitScan } from "./client";
import { ResponseValidationError } from "./parse";
import type { ScanResponse } from "./types";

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
  if (error instanceof HttpError) return error.status === 404 || error.status >= 500;
  return true;
}

export function useScan() {
  const [scan, setScan] = useState<ScanResponse | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [findingError, setFindingError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const submissionController = useRef<AbortController | null>(null);
  const findingController = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      submissionController.current?.abort();
      findingController.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!scan || scan.status === "Finished" || scan.status === "Failed") return;

    let active = true;
    let retryCount = 0;
    let timer: number;
    const controller = new AbortController();

    async function poll(): Promise<void> {
      if (!scan) return;
      try {
        const nextScan = await getScan(scan.scanId, controller.signal, { limit: FINDING_PAGE_SIZE });
        if (!active) return;
        setRequestError(null);
        setCanRetry(false);
        setScan(nextScan);
      } catch (error) {
        if (!active || isAbortError(error)) return;
        const retryDelay = RETRY_DELAYS_MS[retryCount];
        if (retryDelay !== undefined && isRetryable(error)) {
          retryCount += 1;
          setRequestError(
            `Status update failed: ${errorMessage(error)} Retrying in ${retryDelay / 1000} seconds.`,
          );
          timer = window.setTimeout(() => void poll(), retryDelay);
        } else {
          setRequestError(`Status update failed: ${errorMessage(error)}`);
          setCanRetry(true);
        }
      }
    }

    timer = window.setTimeout(() => void poll(), POLL_INTERVAL_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [scan, retryAttempt]);

  const startScan = useCallback(async (repositoryUrl: string) => {
    const normalizedUrl = repositoryUrl.trim();
    if (!normalizedUrl) return;

    submissionController.current?.abort();
    findingController.current?.abort();
    findingController.current = null;
    const controller = new AbortController();
    submissionController.current = controller;
    setSubmitting(true);
    setRequestError(null);
    setFindingError(null);
    setLoadingMore(false);
    setCanRetry(false);
    setScan(null);

    try {
      const submission = await submitScan(normalizedUrl, controller.signal);
      if (submissionController.current === controller) setScan(submission);
    } catch (error) {
      if (submissionController.current === controller && !isAbortError(error)) {
        setRequestError(`Could not start scan: ${errorMessage(error)}`);
      }
    } finally {
      if (submissionController.current === controller) {
        submissionController.current = null;
        setSubmitting(false);
      }
    }
  }, []);

  const loadMoreFindings = useCallback(async () => {
    if (scan?.status !== "Finished" || !scan.nextCursor || findingController.current) return;

    const scanId = scan.scanId;
    const cursor = scan.nextCursor;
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
        setScan((current) => {
          if (current?.scanId !== scanId || current.status !== "Finished" || current.nextCursor !== cursor) {
            return current;
          }
          return {
            ...current,
            criticalVulnerabilities: [...current.criticalVulnerabilities, ...nextPage.criticalVulnerabilities],
            nextCursor: nextPage.nextCursor,
          };
        });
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
  }, [scan]);

  const retryScan = useCallback(() => {
    setRequestError(null);
    setCanRetry(false);
    setRetryAttempt((attempt) => attempt + 1);
  }, []);

  return {
    scan,
    requestError,
    findingError,
    submitting,
    loadingMore,
    canRetry,
    startScan,
    retryScan,
    loadMoreFindings,
  };
}
