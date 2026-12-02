import type { ScannerAvailability } from "../../service/ports/scanner.js";
import type { TrivyServerPool } from "./server-pool.js";

export class AlwaysAvailableScanner implements ScannerAvailability {
  async waitUntilAvailable(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
  }
}

export class TrivyServerAvailability implements ScannerAvailability {
  constructor(private readonly pool: TrivyServerPool) {}

  async waitUntilAvailable(signal?: AbortSignal): Promise<void> {
    await this.pool.waitForHealthy(signal);
  }
}
