import type { ScanHistoryEntry } from "../types";

interface ScanHistoryProps {
  scans: ScanHistoryEntry[];
  selectedScanId: string | null;
  onSelect: (scanId: string) => void;
}

export function ScanHistory({ scans, selectedScanId, onSelect }: ScanHistoryProps) {
  return (
    <section className="scan-history" aria-labelledby="scan-history-title">
      <h2 id="scan-history-title">Scans this session</h2>
      <div className="table-scroll">
        <table aria-labelledby="scan-history-title">
          <thead>
            <tr>
              <th scope="col">Repository</th>
              <th scope="col">Scan ID</th>
              <th scope="col">Status</th>
              <th scope="col">Loaded findings</th>
              <th scope="col">Details</th>
            </tr>
          </thead>
          <tbody>
            {scans.map(({ repositoryUrl, scan }) => {
              const selected = scan.scanId === selectedScanId;
              return (
                <tr className={selected ? "selected-scan-row" : undefined} key={scan.scanId}>
                  <td className="repository-url">{repositoryUrl}</td>
                  <td><code>{scan.scanId}</code></td>
                  <td>
                    <span className={`status status-${scan.status.toLowerCase()}`}>
                      {scan.status}
                    </span>
                  </td>
                  <td>
                    {scan.status === "Finished"
                      ? `${scan.criticalVulnerabilities.length}${scan.nextCursor ? "+" : ""}`
                      : "—"}
                  </td>
                  <td>
                    <button
                      className="scan-select"
                      type="button"
                      aria-label={`View scan ${scan.scanId}`}
                      aria-pressed={selected}
                      onClick={() => onSelect(scan.scanId)}
                    >
                      View
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
