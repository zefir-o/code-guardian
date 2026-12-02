import { PrismaClient, type Job, type Vulnerability } from "@prisma/client";
import type {
  CriticalVulnerability,
  ScanJob,
  ScanJobWithFindings,
  ScanStatus,
} from "../domain/scan.js";
import type { CreateJobInput, ScanRepository } from "./scan-repository.js";

const BATCH_SIZE = 500;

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

function toFinding(finding: Vulnerability): CriticalVulnerability {
  return {
    VulnerabilityID: finding.VulnerabilityID,
    PkgName: finding.PkgName,
    InstalledVersion: finding.InstalledVersion,
    FixedVersion: finding.FixedVersion,
    Title: finding.Title,
    Severity: "CRITICAL",
  };
}

export class PrismaScanRepository implements ScanRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createJob(input: CreateJobInput): Promise<ScanJob> {
    return this.prisma.$transaction(async (tx) => {
      const job = await tx.job.create({
        data: { id: input.id, repositoryUrl: input.repositoryUrl },
      });
      await tx.jobEvent.create({ data: { jobId: job.id, status: "Queued" } });
      return toScanJob(job);
    });
  }

  async claimQueuedJob(): Promise<ScanJob | undefined> {
    return this.prisma.$transaction(async (tx) => {
      const queued = await tx.job.findFirst({
        where: { status: "Queued" },
        orderBy: { createdAt: "asc" },
      });
      if (!queued) {
        return undefined;
      }

      const claimed = await tx.job.updateMany({
        where: { id: queued.id, status: "Queued" },
        data: { status: "Scanning", error: null },
      });
      if (claimed.count !== 1) {
        return undefined;
      }
      await tx.jobEvent.create({ data: { jobId: queued.id, status: "Scanning" } });
      const job = await tx.job.findUniqueOrThrow({ where: { id: queued.id } });
      return toScanJob(job);
    });
  }

  async transitionStatus(id: string, status: ScanStatus, error?: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.job.update({
        where: { id },
        data: { status, error: error ?? null },
      });
      await tx.jobEvent.create({ data: { jobId: id, status, error: error ?? null } });
    });
  }

  async insertVulnerabilities(
    jobId: string,
    findings: readonly CriticalVulnerability[],
  ): Promise<void> {
    for (let offset = 0; offset < findings.length; offset += BATCH_SIZE) {
      const batch = findings.slice(offset, offset + BATCH_SIZE);
      await this.prisma.vulnerability.createMany({
        data: batch.map((finding) => ({ jobId, ...finding })),
      });
    }
  }

  async getJob(id: string): Promise<ScanJobWithFindings | undefined> {
    const job = await this.prisma.job.findUnique({
      where: { id },
      include: { vulnerabilities: { orderBy: { id: "asc" } } },
    });
    if (!job) {
      return undefined;
    }
    return { ...toScanJob(job), vulnerabilities: job.vulnerabilities.map(toFinding) };
  }

  async recoverInterruptedJobs(): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const stale = await tx.job.findMany({ where: { status: "Scanning" }, select: { id: true } });
      for (const job of stale) {
        await tx.job.update({
          where: { id: job.id },
          data: { status: "Failed", error: "service restarted" },
        });
        await tx.jobEvent.create({
          data: { jobId: job.id, status: "Failed", error: "service restarted" },
        });
      }
      return stale.length;
    });
  }

  async ping(): Promise<void> {
    await this.prisma.$queryRaw`SELECT 1`;
  }
}
