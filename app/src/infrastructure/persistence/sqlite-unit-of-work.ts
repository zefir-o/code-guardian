import type { ScanTransaction, ScanUnitOfWork } from "../../service/ports/unit-of-work.js";
import { SqliteAuditTrail } from "./sqlite-audit-trail.js";
import { SqliteJobStore } from "./sqlite-job-store.js";
import type { SqliteDatabase } from "./sqlite-store-client.js";

export class SqliteUnitOfWork implements ScanUnitOfWork {
  constructor(private readonly sqlite: SqliteDatabase) {}

  async run<T>(work: (transaction: ScanTransaction) => Promise<T>): Promise<T> {
    return this.sqlite.transaction(async (transaction) =>
      work({ jobs: new SqliteJobStore(transaction), audit: new SqliteAuditTrail(transaction) }),
    );
  }
}
