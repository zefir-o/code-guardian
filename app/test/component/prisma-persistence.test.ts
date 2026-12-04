import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import test from "node:test";

import { PrismaAuditTrail } from "../../src/infrastructure/persistence/prisma-audit-trail.js";
import { PrismaFindingStore } from "../../src/infrastructure/persistence/prisma-finding-store.js";
import { PrismaJobStore } from "../../src/infrastructure/persistence/prisma-job-store.js";
import { PrismaUnitOfWork } from "../../src/infrastructure/persistence/prisma-unit-of-work.js";
import { SqliteFindingPageQuery } from "../../src/infrastructure/persistence/sqlite-finding-page-query.js";
import { criticalVulnerabilitySizeBytes } from "../../src/domain/critical-vulnerability.js";
import { withTemporarySqliteDatabase } from "../../src/infrastructure/persistence/temporary-sqlite-database.js";
import { ScanLifecycle } from "../../src/service/scan-lifecycle.js";
import { createFinding, silentLogger } from "../helpers/factories.js";

test("Prisma stores preserve job, finding, audit, transaction, and recovery behavior", async () => {
  const databaseFile = await withTemporarySqliteDatabase(silentLogger, async (prisma) => {
    const databases = await prisma.$queryRaw<Array<{ name: string; file: string }>>`PRAGMA database_list`;
    const mainDatabase = databases.find((database) => database.name === "main")?.file;
    assert.ok(mainDatabase);
    assert.match(mainDatabase, /code-guardian-self-test-/);

    const jobs = new PrismaJobStore(prisma);
    const findings = new PrismaFindingStore(prisma, new SqliteFindingPageQuery(prisma));
    const audit = new PrismaAuditTrail(prisma);
    const unitOfWork = new PrismaUnitOfWork(prisma);
    const lifecycle = new ScanLifecycle(unitOfWork);

    const first = await jobs.createJob({ id: "first", repositoryUrl: "https://github.com/one/repo" });
    await jobs.createJob({ id: "second", repositoryUrl: "https://github.com/two/repo" });
    assert.equal(first.status, "Queued");
    assert.equal(first.errorCode, null);
    assert.equal(await jobs.getJob("missing"), undefined);
    assert.equal(await jobs.countQueued(), 2);
    assert.equal((await jobs.findNextQueued())?.id, "first");
    await jobs.ping();

    const claimed = await jobs.updateStatus("first", { status: "Scanning" }, "Queued");
    assert.equal(claimed?.status, "Scanning");
    assert.equal(await jobs.updateStatus("first", { status: "Scanning" }, "Queued"), undefined);
    assert.equal((await jobs.findNextQueued())?.id, "second");
    assert.deepEqual((await jobs.listByStatus("Queued", 100)).map((job) => job.id), ["second"]);
    await assert.rejects(jobs.listByStatus("Queued", 0), /status list limit must be positive/);

    await findings.appendBatch("first", []);
    await findings.appendBatch("first", [
      createFinding({ VulnerabilityID: "CVE-1" }),
      createFinding({ VulnerabilityID: "CVE-2", FixedVersion: null }),
      createFinding({ VulnerabilityID: "CVE-3", Title: null }),
    ]);
    assert.equal(await findings.count("first"), 3);
    assert.equal(await findings.count("second"), 0);
    const empty = await findings.getPage("second", undefined, 500);
    assert.deepEqual(empty, { findings: [] });
    const pageOne = await findings.getPage("first", undefined, 2);
    assert.deepEqual(pageOne.findings.map((finding) => finding.VulnerabilityID), ["CVE-1", "CVE-2"]);
    assert.ok(pageOne.nextCursor);
    const pageTwo = await findings.getPage("first", pageOne.nextCursor, 2);
    assert.deepEqual(pageTwo.findings.map((finding) => finding.VulnerabilityID), ["CVE-3"]);
    assert.equal(pageTwo.nextCursor, undefined);
    const fullFinalPage = await findings.getPage("first", pageOne.nextCursor, 1);
    assert.deepEqual(fullFinalPage.findings, pageTwo.findings);
    assert.ok(fullFinalPage.nextCursor);
    assert.deepEqual(await findings.getPage("first", fullFinalPage.nextCursor, 1), { findings: [] });
    const repeated = createFinding({ VulnerabilityID: "CVE-BYTE", Title: "x".repeat(256) });
    await findings.appendBatch("second", [repeated, repeated, repeated]);
    const byteBounded = new PrismaFindingStore(prisma, new SqliteFindingPageQuery(prisma), criticalVulnerabilitySizeBytes(repeated) * 2);
    const bytePageOne = await byteBounded.getPage("second", undefined, 500);
    assert.equal(bytePageOne.findings.length, 2);
    assert.ok(bytePageOne.nextCursor);
    const bytePageTwo = await byteBounded.getPage("second", bytePageOne.nextCursor, 500);
    assert.equal(bytePageTwo.findings.length, 1);
    assert.equal(bytePageTwo.nextCursor, undefined);
    assert.deepEqual(
      [...bytePageOne.findings, ...bytePageTwo.findings].map((finding) => finding.VulnerabilityID),
      ["CVE-BYTE", "CVE-BYTE", "CVE-BYTE"],
    );
    const keysetPlan = await prisma.$queryRaw<Array<{ detail: string }>>`
      EXPLAIN QUERY PLAN
      SELECT id FROM vulnerabilities
      WHERE jobId = ${"first"} AND id > ${1}
      ORDER BY id ASC LIMIT ${2}
    `;
    assert.match(
      keysetPlan.map((step) => step.detail).join("\n"),
      /USING (?:COVERING )?INDEX "?vulnerabilities_jobId_id_idx"?/,
    );
    await assert.rejects(findings.getPage("first", undefined, 0), /limit must be positive/);
    await assert.rejects(findings.getPage("first", "not-a-cursor", 2), /invalid finding cursor/);
    await assert.rejects(findings.getPage("first", "0", 2), /invalid finding cursor/);

    await audit.record({ scanId: "second", status: "Queued" });
    assert.equal(await lifecycle.claimQueuedJobById("second") !== undefined, true);
    const secondEvents = await prisma.jobEvent.findMany({ where: { jobId: "second" }, orderBy: { id: "asc" } });
    assert.deepEqual(secondEvents.map((event) => event.status), ["Queued", "Scanning"]);

    await assert.rejects(unitOfWork.run(async ({ jobs: transactionJobs, audit: transactionAudit }) => {
      await transactionJobs.createJob({ id: "rolled-back", repositoryUrl: "https://github.com/three/repo" });
      await transactionAudit.record({ scanId: "rolled-back", status: "Queued" });
      throw new Error("rollback now");
    }), /rollback now/);
    assert.equal(await jobs.getJob("rolled-back"), undefined);
    assert.equal(await prisma.jobEvent.count({ where: { jobId: "rolled-back" } }), 0);

    assert.equal(await lifecycle.recoverInterruptedJobs(), 2);
    const recovered = await jobs.getJob("first");
    assert.equal(recovered?.status, "Failed");
    assert.equal(recovered?.errorCode, "SERVICE_RESTARTED");
    assert.equal(recovered?.error, "service restarted");
    const recoveryEvents = await prisma.jobEvent.findMany({ where: { jobId: "first", status: "Failed" } });
    assert.equal(recoveryEvents.length, 1);
    assert.equal(recoveryEvents[0]?.error, "service restarted");
    assert.equal((await jobs.getJob("second"))?.status, "Failed");

    return mainDatabase;
  });

  await assert.rejects(stat(databaseFile), { code: "ENOENT" });
  await assert.rejects(stat(dirname(databaseFile)), { code: "ENOENT" });
});
