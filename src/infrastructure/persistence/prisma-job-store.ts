import type { Job } from "@prisma/client";
import type { ScanJob, ScanStatus } from "../../domain/scan.js";
import type { CreateJobInput, JobStore } from "../../service/ports/job-store.js";
import type { PrismaStoreClient } from "./prisma-store-client.js";

function toScanJob(job: Job): ScanJob {
  return {
    id: job.id,
    repositoryUrl: job.repositoryUrl,
    status: job.status as ScanStatus,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

export class PrismaJobStore implements JobStore {
  constructor(private readonly prisma: PrismaStoreClient) {}

  async createJob(input: CreateJobInput): Promise<ScanJob> {
    const job = await this.prisma.job.create({
      data: { id: input.id, repositoryUrl: input.repositoryUrl },
    });
    return toScanJob(job);
  }

  async getJob(id: string): Promise<ScanJob | undefined> {
    const job = await this.prisma.job.findUnique({ where: { id } });
    return job ? toScanJob(job) : undefined;
  }

  async findNextQueued(): Promise<ScanJob | undefined> {
    const job = await this.prisma.job.findFirst({
      where: { status: "Queued" },
      orderBy: { createdAt: "asc" },
    });
    return job ? toScanJob(job) : undefined;
  }

  async listByStatus(status: ScanStatus): Promise<ScanJob[]> {
    const jobs = await this.prisma.job.findMany({ where: { status }, orderBy: { createdAt: "asc" } });
    return jobs.map(toScanJob);
  }

  async updateStatus(
    id: string,
    status: ScanStatus,
    error?: string,
    expectedStatus?: ScanStatus,
  ): Promise<ScanJob | undefined> {
    const updated = await this.prisma.job.updateMany({
      where: { id, ...(expectedStatus ? { status: expectedStatus } : {}) },
      data: { status, error: error ?? null },
    });
    if (updated.count !== 1) return undefined;
    const job = await this.prisma.job.findUniqueOrThrow({ where: { id } });
    return toScanJob(job);
  }

  async ping(): Promise<void> {
    await this.prisma.$queryRaw`SELECT 1`;
  }
}
