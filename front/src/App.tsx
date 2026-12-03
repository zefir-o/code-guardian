import { FindingsTable } from "./components/FindingsTable";
import { ScanForm } from "./components/ScanForm";
import { ScanStatus } from "./components/ScanStatus";
import { useScan } from "./useScan";

export default function App() {
  const {
    scan,
    requestError,
    findingError,
    submitting,
    loadingMore,
    canRetry,
    startScan,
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

        {scan && (
          <section className="status-panel">
            <ScanStatus scan={scan} />
            {scan.status === "Finished" && (
              <FindingsTable
                findings={scan.criticalVulnerabilities}
                nextCursor={scan.nextCursor}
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
