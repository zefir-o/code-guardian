import { useEffect, useRef, useState, type FormEvent } from "react";
import { getScan, submitScan, type ScanResponse } from "./api";

const POLL_INTERVAL_MS = 2000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "An unexpected error occurred";
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

export default function App() {
  const [repositoryUrl, setRepositoryUrl] = useState("");
  const [scan, setScan] = useState<ScanResponse | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submissionController = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => submissionController.current?.abort();
  }, []);

  useEffect(() => {
    if (!scan || scan.status === "Finished" || scan.status === "Failed") return;

    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void getScan(scan.scanId, controller.signal)
        .then((nextScan) => {
          if (active) setScan(nextScan);
        })
        .catch((error: unknown) => {
          if (active && !isAbortError(error)) {
            setRequestError(`Status update failed: ${errorMessage(error)}`);
          }
        });
    }, POLL_INTERVAL_MS);

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [scan]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalizedUrl = repositoryUrl.trim();
    if (!normalizedUrl) return;

    submissionController.current?.abort();
    const controller = new AbortController();
    submissionController.current = controller;
    setSubmitting(true);
    setRequestError(null);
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
  }

  return (
    <main className="page-shell">
      <section className="panel" aria-labelledby="page-title">
        <p className="eyebrow">Repository security</p>
        <h1 id="page-title">Code Guardian</h1>
        <p className="intro">Scan a GitHub repository and review its critical vulnerabilities.</p>

        <form className="scan-form" onSubmit={(event) => void handleSubmit(event)}>
          <label htmlFor="repository-url">GitHub repository URL</label>
          <div className="form-row">
            <input
              id="repository-url"
              name="repositoryUrl"
              type="url"
              value={repositoryUrl}
              onChange={(event) => setRepositoryUrl(event.target.value)}
              placeholder="https://github.com/owner/repository"
              aria-describedby="repository-hint"
              autoComplete="url"
              spellCheck={false}
              required
            />
            <button type="submit" disabled={submitting || !repositoryUrl.trim()}>
              {submitting ? "Starting…" : "Start"}
            </button>
          </div>
          <p id="repository-hint" className="hint">
            Use a public repository URL in the form https://github.com/owner/repository.
          </p>
        </form>

        {scan && (
          <section className="status-panel" aria-live="polite" aria-atomic="true">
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
            {scan.status === "Finished" && (
              <section className="results" aria-labelledby="results-title">
                <h3 id="results-title">Critical vulnerabilities ({scan.criticalVulnerabilities.length})</h3>
                {scan.criticalVulnerabilities.length === 0 ? (
                  <p className="empty-results">No critical vulnerabilities found.</p>
                ) : (
                  <div className="table-scroll">
                    <table>
                      <thead>
                        <tr>
                          <th scope="col">Vulnerability ID</th>
                          <th scope="col">Package</th>
                          <th scope="col">Installed version</th>
                          <th scope="col">Fixed version</th>
                          <th scope="col">Title</th>
                          <th scope="col">Severity</th>
                        </tr>
                      </thead>
                      <tbody>
                        {scan.criticalVulnerabilities.map((finding, index) => (
                          <tr key={`${finding.VulnerabilityID}-${finding.PkgName}-${index}`}>
                            <td>{finding.VulnerabilityID}</td>
                            <td>{finding.PkgName}</td>
                            <td>{finding.InstalledVersion}</td>
                            <td>{finding.FixedVersion || "—"}</td>
                            <td>{finding.Title || "—"}</td>
                            <td>{finding.Severity}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            )}
          </section>
        )}

        {requestError && (
          <p className="error" role="alert">
            {requestError}
          </p>
        )}
      </section>
    </main>
  );
}
