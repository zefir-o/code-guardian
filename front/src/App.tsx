import { FindingsTable } from "./components/FindingsTable";
import { ScanForm } from "./components/ScanForm";
import { ScanHistory } from "./components/ScanHistory";
import { ScanStatus } from "./components/ScanStatus";
import { useScan } from "./useScan";

export default function App() {
  const {
    scans,
    selectedScan,
    requestError,
    findingError,
    submitting,
    loadingMore,
    pollingPaused,
    canRetry,
    startScan,
    selectScan,
    retryScan,
    loadMoreFindings,
  } = useScan();

  return (
    <main className="page-shell">
      <section className="panel" aria-labelledby="page-title">
        <p className="eyebrow">Repository security</p>
        <h1 id="page-title">Code Guardian</h1>
        <p className="intro">Scan a GitHub repository and review its critical vulnerabilities.</p>

        <ScanForm submitting={submitting} onSubmit={startScan} />

        {scans.length > 0 && (
          <ScanHistory
            scans={scans}
            selectedScanId={selectedScan?.scanId ?? null}
            onSelect={selectScan}
          />
        )}

        {selectedScan && (
          <section className="status-panel">
            <ScanStatus scan={selectedScan} pollingPaused={pollingPaused} />
            {selectedScan.status === "Finished" && (
              <FindingsTable
                key={selectedScan.scanId}
                findings={selectedScan.criticalVulnerabilities}
                nextCursor={selectedScan.nextCursor}
                loadingMore={loadingMore}
                error={findingError}
                onShowMore={loadMoreFindings}
              />
            )}
          </section>
        )}

        {requestError && <p className="error" role="alert">{requestError}</p>}
        {requestError && canRetry && (
          <button className="retry" type="button" onClick={retryScan}>
            Retry
          </button>
        )}
      </section>
    </main>
  );
}
