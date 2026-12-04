import type { ScanResponse } from "../types";

interface ScanStatusProps {
  scan: ScanResponse;
  pollingPaused: boolean;
}

export function ScanStatus({ scan, pollingPaused }: ScanStatusProps) {
  return (
    <>
      <div className="status-heading">
        <h2>Scan status</h2>
        <span
          className={`status status-${scan.status.toLowerCase()}`}
          aria-live="polite"
          aria-atomic="true"
        >
          {scan.status}
        </span>
      </div>
      <p className="scan-id">
        Scan ID: <code>{scan.scanId}</code>
      </p>
      {(scan.status === "Queued" || scan.status === "Scanning") && (
        <p className="hint" aria-live="polite">
          {pollingPaused
            ? "Automatic status updates are paused. Use Retry to check for updates manually."
            : "Checking for updates every two seconds."}
        </p>
      )}
      {scan.status === "Failed" && (
        <p className="error" role="alert">
          {scan.error || "The scan failed."}
          {scan.errorCode && <span className="error-code"> ({scan.errorCode})</span>}
        </p>
      )}
    </>
  );
}
