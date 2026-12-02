import type { JobStore } from "./ports/job-store.js";

export class ReadinessService {
  constructor(
    private readonly jobs: JobStore,
    private readonly acceptingWork: () => boolean,
  ) {}

  async isReady(): Promise<boolean> {
    if (!this.acceptingWork()) return false;
    try {
      await this.jobs.ping();
      return true;
    } catch {
      return false;
    }
  }
}
