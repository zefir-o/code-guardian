import type { Job } from "../../generated/prisma/client.js";
import type { ScanErrorCode, ScanJob, ScanStatus } from "../../domain/scan.js";
import type { CreateJobInput, JobStatusUpdate, JobStore } from "../../service/ports/job-store.js";
import { runStoreOperation, type PrismaStoreClient } from "./prisma-store-client.js";

function toScanJob(job: Job): ScanJob {
  return {
    id: job.id,
    repositoryUrl: job.repositoryUrl,
    status: job.status as ScanStatus,
    errorCode: job.errorCode as ScanErrorCode | null,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

export class PrismaJobStore implements JobStore {
  constructor(private readonly prisma: PrismaStoreClient) {}

  async createJob(input: CreateJobInput): Promise<ScanJob> {
    return runStoreOperation(this.prisma, async (client) => {
      const job = await client.job.create({
        data: { id: input.id, repositoryUrl: input.repositoryUrl },
      });
      return toScanJob(job);
    });
  }

  async countQueued(): Promise<number> {
    return runStoreOperation(this.prisma, (client) => client.job.count({
      where: { status: "Queued" },
    }));
  }

  async getJob(id: string): Promise<ScanJob | undefined> {
    return runStoreOperation(this.prisma, async (client) => {
      const job = await client.job.findUnique({ where: { id } });
      return job ? toScanJob(job) : undefined;
    });
  }

  async findNextQueued(): Promise<ScanJob | undefined> {
    return runStoreOperation(this.prisma, async (client) => {
      const job = await client.job.findFirst({
        where: { status: "Queued" },
        orderBy: { createdAt: "asc" },
      });
      return job ? toScanJob(job) : undefined;
    });
  }

  async listByStatus(status: ScanStatus, limit: number): Promise<ScanJob[]> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("status list limit must be positive");
    return runStoreOperation(this.prisma, async (client) => {
      const jobs = await client.job.findMany({
        where: { status },
        orderBy: { createdAt: "asc" },
        take: limit,
      });
      return jobs.map(toScanJob);
    });
  }

  async updateStatus(
    id: string,
    update: JobStatusUpdate,
    expectedStatus?: ScanStatus,
  ): Promise<ScanJob | undefined> {
    return runStoreOperation(this.prisma, async (client) => {
      const failure = update.status === "Failed" ? update.failure : undefined;
      const updated = await client.job.updateMany({
        where: { id, ...(expectedStatus ? { status: expectedStatus } : {}) },
        data: {
          status: update.status,
          errorCode: failure?.code ?? null,
          error: failure?.message ?? null,
        },
      });
      if (updated.count !== 1) return undefined;
      const job = await client.job.findUniqueOrThrow({ where: { id } });
      return toScanJob(job);
    });
  }

  async ping(): Promise<void> {
    await runStoreOperation(this.prisma, async (client) => {
      await client.$queryRaw`SELECT 1`;
    });
  }
}
