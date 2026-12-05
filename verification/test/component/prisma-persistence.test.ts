import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { PrismaAuditTrail } from "../../../app/dist/infrastructure/persistence/prisma-audit-trail.js";
import { PrismaFindingStore } from "../../../app/dist/infrastructure/persistence/prisma-finding-store.js";
import { PrismaJobStore } from "../../../app/dist/infrastructure/persistence/prisma-job-store.js";
import { PrismaUnitOfWork } from "../../../app/dist/infrastructure/persistence/prisma-unit-of-work.js";
import { createPrismaClient, resolveApplicationDatabaseUrl } from "../../../app/dist/infrastructure/persistence/create-prisma-client.js";
import { SqliteFindingPageQuery } from "../../../app/dist/infrastructure/persistence/sqlite-finding-page-query.js";
import { criticalVulnerabilitySizeBytes } from "../../../app/dist/domain/critical-vulnerability.js";
import { withTemporarySqliteDatabase } from "../../src/temporary-sqlite-database.js";
import { ScanLifecycle } from "../../../app/dist/service/scan-lifecycle.js";
import { createFinding, deferred, silentLogger } from "../helpers/factories.js";
import { temporaryDirectory } from "../helpers/temporary-directory.js";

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
    const timestampStorage = await prisma.$queryRaw<Array<{ storage: string }>>`
      SELECT typeof("createdAt") AS "storage" FROM "jobs" WHERE "id" = ${"first"}
    `;
    assert.equal(timestampStorage[0]?.storage, "integer", "Prisma 6 timestamp representation must remain compatible");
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
    await jobs.createJob({ id: "oversized", repositoryUrl: "https://github.com/oversized/repo" });
    const oversized = createFinding({ VulnerabilityID: "CVE-OVERSIZED", Title: "x".repeat(1024) });
    await findings.appendBatch("oversized", [oversized]);
    const strictPageBudget = new PrismaFindingStore(
      prisma,
      new SqliteFindingPageQuery(prisma),
      criticalVulnerabilitySizeBytes(oversized) - 1,
    );
    await assert.rejects(
      strictPageBudget.getPage("oversized", undefined, 500),
      /stored finding exceeds the .* page budget/,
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

test("root finding writes cannot join and roll back with an unrelated unit of work", async () => {
  await withTemporarySqliteDatabase(silentLogger, async (prisma) => {
    const jobs = new PrismaJobStore(prisma);
    const findings = new PrismaFindingStore(prisma, new SqliteFindingPageQuery(prisma));
    const unitOfWork = new PrismaUnitOfWork(prisma);
    await jobs.createJob({ id: "finding-owner", repositoryUrl: "https://github.com/one/repo" });

    const transactionStarted = deferred<void>();
    const releaseTransaction = deferred<void>();
    const rolledBack = unitOfWork.run(async ({ jobs: transactionJobs }) => {
      await transactionJobs.createJob({ id: "rolled-back", repositoryUrl: "https://github.com/two/repo" });
      transactionStarted.resolve();
      await releaseTransaction.promise;
      throw new Error("rollback unrelated work");
    });
    await transactionStarted.promise;

    let appendCompleted = false;
    const appended = findings.appendBatch("finding-owner", [createFinding()]).then(() => {
      appendCompleted = true;
    });
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    assert.equal(appendCompleted, false, "the root write must wait for the open transaction");

    releaseTransaction.resolve();
    await assert.rejects(rolledBack, /rollback unrelated work/);
    await appended;
    assert.equal(await findings.count("finding-owner"), 1, "the acknowledged finding must survive rollback");
    assert.equal(await jobs.getJob("rolled-back"), undefined);
  });
});

test("aborts a finding write after the root-client lock wait without writing on release", async () => {
  await withTemporarySqliteDatabase(silentLogger, async (prisma) => {
    const jobs = new PrismaJobStore(prisma);
    const findings = new PrismaFindingStore(prisma, new SqliteFindingPageQuery(prisma));
    const unitOfWork = new PrismaUnitOfWork(prisma);
    await jobs.createJob({ id: "finding-owner", repositoryUrl: "https://github.com/one/repo" });

    const transactionStarted = deferred<void>();
    const releaseTransaction = deferred<void>();
    const transaction = unitOfWork.run(async ({ jobs: transactionJobs }) => {
      await transactionJobs.createJob({ id: "transaction-owner", repositoryUrl: "https://github.com/two/repo" });
      transactionStarted.resolve();
      await releaseTransaction.promise;
    });
    await transactionStarted.promise;

    const controller = new AbortController();
    let appendCompleted = false;
    const appended = findings.appendBatch("finding-owner", [createFinding()], controller.signal).then(() => {
      appendCompleted = true;
    });
    const rejected = assert.rejects(appended, { name: "AbortError" });
    await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
    assert.equal(appendCompleted, false, "the root write must be waiting for the open transaction");

    controller.abort();
    releaseTransaction.resolve();
    await transaction;
    await rejected;

    assert.equal(appendCompleted, false);
    assert.equal(await findings.count("finding-owner"), 0);
  });
});

test("Prisma CLI and runtime database selectors resolve consistently", async (t) => {
  const directory = await temporaryDirectory(t, "code-guardian-database-url-");
  const databaseFile = resolve(directory, "configured.db").replaceAll("\\", "/");
  const previousDatabaseUrl = process.env.CODE_GUARDIAN_DATABASE_URL;
  process.env.CODE_GUARDIAN_DATABASE_URL = `file:${databaseFile}`;
  t.after(() => {
    if (previousDatabaseUrl === undefined) {
      delete process.env.CODE_GUARDIAN_DATABASE_URL;
    } else {
      process.env.CODE_GUARDIAN_DATABASE_URL = previousDatabaseUrl;
    }
  });

  const applicationRoot = fileURLToPath(new URL("../../../app/", import.meta.url));
  const migration = spawnSync(process.execPath, [
    resolve(applicationRoot, "node_modules/prisma/build/index.js"),
    "migrate",
    "deploy",
  ], {
    cwd: applicationRoot,
    env: { ...process.env, CODE_GUARDIAN_DATABASE_URL: `file:${databaseFile}` },
    encoding: "utf8",
  });
  assert.equal(migration.status, 0, `${migration.stdout}\n${migration.stderr}`);

  const prisma = createPrismaClient();
  try {
    const databases = await prisma.$queryRaw<Array<{ name: string; file: string }>>`PRAGMA database_list`;
    const mainDatabase = databases.find((database) => database.name === "main")?.file;
    assert.equal(mainDatabase?.replaceAll("\\", "/"), databaseFile);
    assert.equal(await prisma.job.count(), 0, "the runtime must read the database migrated through the CLI");
  } finally {
    await prisma.$disconnect();
  }

  const packageRelative = resolveApplicationDatabaseUrl("file:./data/code-guardian.db");
  const expected = `file:${resolve(applicationRoot, "data/code-guardian.db").replaceAll("\\", "/")}`;
  assert.equal(packageRelative, expected, "relative paths must not depend on process.cwd()");
  assert.equal(resolveApplicationDatabaseUrl(), `file:${databaseFile}`);
  assert.throws(() => resolveApplicationDatabaseUrl("postgres://localhost/jobs"), /must start with file:/);
  assert.throws(() => resolveApplicationDatabaseUrl("file:"), /must name a SQLite file/);
  assert.throws(() => resolveApplicationDatabaseUrl("file:jobs.db?mode=rw"), /without query parameters/);
});
