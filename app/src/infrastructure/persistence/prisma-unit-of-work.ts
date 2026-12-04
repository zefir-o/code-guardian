import type { PrismaClient } from "../../generated/prisma/client.js";
import type { ScanTransaction, ScanUnitOfWork } from "../../service/ports/unit-of-work.js";
import { PrismaAuditTrail } from "./prisma-audit-trail.js";
import { PrismaJobStore } from "./prisma-job-store.js";
import { runRootStoreOperation } from "./prisma-store-client.js";

export class PrismaUnitOfWork implements ScanUnitOfWork {
  constructor(private readonly prisma: PrismaClient) {}

  async run<T>(work: (transaction: ScanTransaction) => Promise<T>): Promise<T> {
    return runRootStoreOperation(this.prisma, () => this.prisma.$transaction(async (tx) =>
      work({ jobs: new PrismaJobStore(tx), audit: new PrismaAuditTrail(tx) }),
    ));
  }
}
