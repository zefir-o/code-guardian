import { useEffect, useRef, useState } from "react";
import type { CriticalVulnerability } from "../types";

interface FindingsTableProps {
  findings: CriticalVulnerability[];
  nextCursor?: string;
  loadingMore: boolean;
  error: string | null;
  onShowMore: () => Promise<void>;
}

export function FindingsTable({ findings, nextCursor, loadingMore, error, onShowMore }: FindingsTableProps) {
  const [paginationMessage, setPaginationMessage] = useState("");
  const resultsTitle = useRef<HTMLHeadingElement>(null);
  const pendingPage = useRef<{ findingCount: number; cursor?: string } | null>(null);

  useEffect(() => {
    const request = pendingPage.current;
    if (!request || loadingMore) return;
    pendingPage.current = null;

    const pageCompleted = findings.length !== request.findingCount || nextCursor !== request.cursor;
    if (!pageCompleted || error) {
      setPaginationMessage("");
      return;
    }

    setPaginationMessage(nextCursor
      ? `Now showing ${findings.length} critical vulnerabilities.`
      : `All findings loaded. Showing ${findings.length} critical vulnerabilities.`);
    if (!nextCursor) resultsTitle.current?.focus();
  }, [error, findings.length, loadingMore, nextCursor]);

  function handleShowMore() {
    pendingPage.current = { findingCount: findings.length, cursor: nextCursor };
    setPaginationMessage("");
    void onShowMore();
  }

  return (
    <section className="results" aria-labelledby="results-title">
      <h3 id="results-title" ref={resultsTitle} tabIndex={-1}>Critical vulnerabilities ({findings.length})</h3>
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
        <button className="show-more" type="button" disabled={loadingMore} onClick={handleShowMore}>
          {loadingMore ? "Loading…" : "Show more"}
        </button>
      )}
      <div className="pagination-status" role="status" aria-live="polite" aria-atomic="true">
        {loadingMore ? "Loading more findings…" : paginationMessage}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}
