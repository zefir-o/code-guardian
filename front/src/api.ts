export interface CriticalVulnerability {
  VulnerabilityID: string;
  PkgName: string;
  InstalledVersion: string;
  FixedVersion: string | null;
  Title: string | null;
  Severity: "CRITICAL";
}

export interface ScanSubmission {
  scanId: string;
  status: "Queued";
}

export type ScanResponse =
  | { scanId: string; status: "Queued" | "Scanning" }
  | { scanId: string; status: "Failed"; errorCode?: string; error?: string }
  | { scanId: string; status: "Finished"; criticalVulnerabilities: CriticalVulnerability[] };

async function responseError(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => undefined);
  if (typeof body === "object" && body !== null) {
    const message = Reflect.get(body, "error");
    if (typeof message === "string" && message.length > 0) return message;
  }
  return `Request failed with HTTP ${response.status}`;
}

async function request<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await fetch(input, init);
  if (!response.ok) throw new Error(await responseError(response));
  return (await response.json()) as T;
}

export function submitScan(repositoryUrl: string, signal: AbortSignal): Promise<ScanSubmission> {
  return request<ScanSubmission>("/api/scan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repositoryUrl }),
    signal,
  });
}

export function getScan(scanId: string, signal: AbortSignal): Promise<ScanResponse> {
  return request<ScanResponse>(`/api/scan/${encodeURIComponent(scanId)}`, { signal });
}
