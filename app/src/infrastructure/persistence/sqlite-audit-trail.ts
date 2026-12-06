import type { AuditEventInput, AuditTrail } from "../../service/ports/audit-trail.js";
import { runStoreOperation, type SqliteStoreClient } from "./sqlite-store-client.js";

export class SqliteAuditTrail implements AuditTrail {
  constructor(private readonly sqlite: SqliteStoreClient) {}

  async record(event: AuditEventInput): Promise<void> {
    await runStoreOperation(this.sqlite, (client) => {
      client.run(
        'INSERT INTO "job_events" ("jobId", "status", "error", "createdAt") VALUES (?, ?, ?, ?)',
        [event.scanId, event.status, event.error ?? null, Date.now()],
      );
    });
  }
}
