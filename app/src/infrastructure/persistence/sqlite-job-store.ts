import type { ScanErrorCode, ScanJob, ScanStatus } from "../../domain/scan.js";
import type { CreateJobInput, JobStatusUpdate, JobStore } from "../../service/ports/job-store.js";
import { runStoreOperation, type SqliteStoreClient } from "./sqlite-store-client.js";

interface JobRow {
  id: string;
  repositoryUrl: string;
  status: string;
  errorCode: string | null;
  error: string | null;
  createdAt: number | bigint | string;
  updatedAt: number | bigint | string;
}

function toDate(value: number | bigint | string): Date {
  const date = typeof value === "string" ? new Date(value) : new Date(Number(value));
  if (!Number.isFinite(date.getTime())) throw new Error("invalid stored SQLite timestamp");
  return date;
}

function toScanJob(job: JobRow): ScanJob {
  return {
    id: job.id,
    repositoryUrl: job.repositoryUrl,
    status: job.status as ScanStatus,
    errorCode: job.errorCode as ScanErrorCode | null,
    error: job.error,
    createdAt: toDate(job.createdAt),
    updatedAt: toDate(job.updatedAt),
  };
}

const JOB_COLUMNS = '"id", "repositoryUrl", "status", "errorCode", "error", "createdAt", "updatedAt"';

export class SqliteJobStore implements JobStore {
  constructor(private readonly sqlite: SqliteStoreClient) {}

  async createJob(input: CreateJobInput): Promise<ScanJob> {
    return runStoreOperation(this.sqlite, (client) => {
      const timestamp = Date.now();
      client.run(
        'INSERT INTO "jobs" ("id", "repositoryUrl", "createdAt", "updatedAt") VALUES (?, ?, ?, ?)',
        [input.id, input.repositoryUrl, timestamp, timestamp],
      );
      const job = client.get<JobRow>(`SELECT ${JOB_COLUMNS} FROM "jobs" WHERE "id" = ?`, [input.id]);
      if (!job) throw new Error("created SQLite job could not be read");
      return toScanJob(job);
    });
  }

  async countQueued(): Promise<number> {
    return runStoreOperation(this.sqlite, (client) => {
      const row = client.get<{ count: number }>('SELECT COUNT(*) AS "count" FROM "jobs" WHERE "status" = ?', ["Queued"]);
      return Number(row?.count ?? 0);
    });
  }

  async getJob(id: string): Promise<ScanJob | undefined> {
    return runStoreOperation(this.sqlite, (client) => {
      const job = client.get<JobRow>(`SELECT ${JOB_COLUMNS} FROM "jobs" WHERE "id" = ?`, [id]);
      return job ? toScanJob(job) : undefined;
    });
  }

  async findNextQueued(): Promise<ScanJob | undefined> {
    return runStoreOperation(this.sqlite, (client) => {
      const job = client.get<JobRow>(
        `SELECT ${JOB_COLUMNS} FROM "jobs" WHERE "status" = ? ORDER BY "createdAt" ASC, "rowid" ASC LIMIT 1`,
        ["Queued"],
      );
      return job ? toScanJob(job) : undefined;
    });
  }

  async listByStatus(status: ScanStatus, limit: number): Promise<ScanJob[]> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("status list limit must be positive");
    return runStoreOperation(this.sqlite, (client) => {
      const jobs = client.all<JobRow>(
        `SELECT ${JOB_COLUMNS} FROM "jobs" WHERE "status" = ? ORDER BY "createdAt" ASC, "rowid" ASC LIMIT ?`,
        [status, limit],
      );
      return jobs.map(toScanJob);
    });
  }

  async updateStatus(
    id: string,
    update: JobStatusUpdate,
    expectedStatus?: ScanStatus,
  ): Promise<ScanJob | undefined> {
    return runStoreOperation(this.sqlite, (client) => {
      const failure = update.status === "Failed" ? update.failure : undefined;
      const parameters = [update.status, failure?.code ?? null, failure?.message ?? null, Date.now(), id];
      if (expectedStatus) parameters.push(expectedStatus);
      const updated = client.run(
        `UPDATE "jobs" SET "status" = ?, "errorCode" = ?, "error" = ?, "updatedAt" = ?
         WHERE "id" = ? ${expectedStatus ? 'AND "status" = ?' : ""}`,
        parameters,
      );
      if (Number(updated.changes) !== 1) return undefined;
      const job = client.get<JobRow>(`SELECT ${JOB_COLUMNS} FROM "jobs" WHERE "id" = ?`, [id]);
      if (!job) throw new Error("updated SQLite job could not be read");
      return toScanJob(job);
    });
  }

  async ping(): Promise<void> {
    await runStoreOperation(this.sqlite, (client) => { client.get("SELECT 1"); });
  }
}
