import type { AuditEventInput, AuditTrail } from "../../service/ports/audit-trail.js";
import type { PrismaStoreClient } from "./prisma-store-client.js";

export class PrismaAuditTrail implements AuditTrail {
  constructor(private readonly prisma: PrismaStoreClient) {}

  async record(event: AuditEventInput): Promise<void> {
    await this.prisma.jobEvent.create({
      data: { jobId: event.scanId, status: event.status, error: event.error ?? null },
    });
  }
}
