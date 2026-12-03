import type { CriticalVulnerability } from "../types";

interface FindingsTableProps {
  findings: CriticalVulnerability[];
  nextCursor?: string;
  loadingMore: boolean;
  error: string | null;
  onShowMore: () => Promise<void>;
}

export function FindingsTable({ findings, nextCursor, loadingMore, error, onShowMore }: FindingsTableProps) {
  return (
    <section className="results" aria-labelledby="results-title">
      <h3 id="results-title">Critical vulnerabilities ({findings.length})</h3>
      {findings.length === 0 ? (
        <p className="empty-results">No critical vulnerabilities found.</p>
      ) : (
        <div className="table-scroll">
          <table aria-labelledby="results-title">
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
              {findings.map((finding, index) => (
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
      {nextCursor && (
        <button className="show-more" type="button" disabled={loadingMore} onClick={() => void onShowMore()}>
          {loadingMore ? "Loading…" : "Show more"}
        </button>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
