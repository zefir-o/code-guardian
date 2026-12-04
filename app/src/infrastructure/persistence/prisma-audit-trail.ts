import type { AuditEventInput, AuditTrail } from "../../service/ports/audit-trail.js";
import { runStoreOperation, type PrismaStoreClient } from "./prisma-store-client.js";

export class PrismaAuditTrail implements AuditTrail {
  constructor(private readonly prisma: PrismaStoreClient) {}

  async record(event: AuditEventInput): Promise<void> {
    await runStoreOperation(this.prisma, (client) => client.jobEvent.create({
      data: { jobId: event.scanId, status: event.status, error: event.error ?? null },
    }));
  }
}
