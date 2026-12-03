import type { Logger } from "../../service/ports/logger.js";
import { sanitizeUrlForLog } from "../../service/url-sanitizer.js";

interface ServerState {
  url: string;
  healthy: boolean;
  inFlight: number;
  updatedAt?: string;
}

export interface ServerLease {
  url: string;
  release(): void;
}

interface VersionResponse {
  VulnerabilityDB?: {
    UpdatedAt?: string;
  };
}

function isVersionResponse(value: unknown): value is VersionResponse {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const database = Reflect.get(value, "VulnerabilityDB");
  return (
    typeof database === "object" &&
    database !== null &&
    typeof Reflect.get(database, "UpdatedAt") === "string" &&
    Reflect.get(database, "UpdatedAt") !== ""
  );
}

function normalizedUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

export class TrivyServerPool {
  private readonly servers: ServerState[];
  private readonly probeInterval: NodeJS.Timeout | undefined;
  private cursor = 0;
  private stopped = false;
  private probing = false;
  private changeVersion = 0;

  constructor(
    urls: readonly string[],
    private readonly logger: Logger,
    private readonly probeIntervalMs = 30_000,
  ) {
    if (urls.length === 0) {
      throw new Error("at least one Trivy server is required");
    }
    this.servers = urls.map((url) => ({ url: normalizedUrl(url), healthy: false, inFlight: 0 }));
    this.probeInterval = setInterval(() => void this.probeNow(), this.probeIntervalMs);
    this.probeInterval.unref();
  }

  async start(): Promise<void> {
    await this.probeNow();
  }

  stop(): void {
    this.stopped = true;
    if (this.probeInterval) clearInterval(this.probeInterval);
    this.changeVersion += 1;
  }

  hasHealthyServer(): boolean {
    return this.servers.some((server) => server.healthy);
  }

  async waitForHealthy(signal?: AbortSignal): Promise<void> {
    let logged = false;
    while (!this.hasHealthyServer()) {
      if (this.stopped) throw new Error("Trivy server pool is stopped");
      if (signal?.aborted) throw new Error("stopped while waiting for a healthy Trivy server");
      if (!logged) {
        this.logger.warn("no healthy Trivy servers; queued scans are waiting");
        logged = true;
      }
      await this.waitForChange(signal);
    }
  }

  async acquire(signal?: AbortSignal): Promise<ServerLease> {
    await this.waitForHealthy(signal);
    if (this.stopped) throw new Error("Trivy server pool is stopped");

    let selectedIndex = -1;
    let selectedLoad = Number.POSITIVE_INFINITY;
    for (let offset = 0; offset < this.servers.length; offset += 1) {
      const index = (this.cursor + offset) % this.servers.length;
      const server = this.servers[index];
      if (server?.healthy && server.inFlight < selectedLoad) {
        selectedIndex = index;
        selectedLoad = server.inFlight;
      }
    }
    const selected = this.servers[selectedIndex];
    if (!selected) {
      return this.acquire(signal);
    }

    selected.inFlight += 1;
    this.cursor = (selectedIndex + 1) % this.servers.length;
    let released = false;
    return {
      url: selected.url,
      release: () => {
        if (released) return;
        released = true;
        selected.inFlight -= 1;
        this.changeVersion += 1;
      },
    };
  }

  async probeNow(): Promise<void> {
    if (this.probing || this.stopped) return;
    this.probing = true;
    try {
      await Promise.all(this.servers.map((server) => this.probe(server)));
      const healthy = this.servers.filter((server) => server.healthy);
      const versions = new Map<string, string[]>();
      for (const server of healthy) {
        const urls = versions.get(server.updatedAt ?? "") ?? [];
        urls.push(sanitizeUrlForLog(server.url));
        versions.set(server.updatedAt ?? "", urls);
      }
      if (versions.size > 1) {
        this.logger.warn("Trivy vulnerability database UpdatedAt drift detected", {
          databaseVersions: Object.fromEntries(versions),
        });
      }
    } finally {
      this.probing = false;
      this.changeVersion += 1;
    }
  }

  private async probe(server: ServerState): Promise<void> {
    const logUrl = sanitizeUrlForLog(server.url);
    try {
      const health = await fetch(`${server.url}/healthz`, { signal: AbortSignal.timeout(5000) });
      if (!health.ok) throw new Error(`healthz returned ${health.status}`);
      const version = await fetch(`${server.url}/version`, { signal: AbortSignal.timeout(5000) });
      if (!version.ok) throw new Error(`version returned ${version.status}`);
      const body: unknown = await version.json();
      if (!isVersionResponse(body)) {
        server.healthy = false;
        server.updatedAt = undefined;
        this.logger.warn("Trivy server vulnerability database is not ready", { server: logUrl });
        return;
      }
      server.healthy = true;
      server.updatedAt = body.VulnerabilityDB?.UpdatedAt;
    } catch (error) {
      server.healthy = false;
      server.updatedAt = undefined;
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn("Trivy server health probe failed", {
        server: logUrl,
        error: message.replaceAll(server.url, logUrl.replace(/\/+$/, "")),
      });
    }
  }

  private async waitForChange(signal?: AbortSignal): Promise<void> {
    const initialVersion = this.changeVersion;
    while (initialVersion === this.changeVersion && !this.stopped) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          clearTimeout(timeout);
          reject(new Error("stopped while waiting for a healthy Trivy server"));
        };
        const timeout = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, Math.min(this.probeIntervalMs, 1000));
        timeout.unref();
        if (signal?.aborted) {
          clearTimeout(timeout);
          reject(new Error("stopped while waiting for a healthy Trivy server"));
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}
