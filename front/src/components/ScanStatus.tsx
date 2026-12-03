import type { ScanResponse } from "../types";

export function ScanStatus({ scan }: { scan: ScanResponse }) {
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
        <p className="hint" aria-live="polite">Checking for updates every two seconds.</p>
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
