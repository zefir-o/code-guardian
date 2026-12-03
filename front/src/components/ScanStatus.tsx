import type { ScanResponse } from "../api";

export function ScanStatus({ scan }: { scan: ScanResponse }) {
  return (
    <>
      <div className="status-heading">
        <h2>Scan status</h2>
        <span className={`status status-${scan.status.toLowerCase()}`}>{scan.status}</span>
      </div>
      <p className="scan-id">
        Scan ID: <code>{scan.scanId}</code>
      </p>
      {(scan.status === "Queued" || scan.status === "Scanning") && (
        <p className="hint">Checking for updates every two seconds.</p>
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
