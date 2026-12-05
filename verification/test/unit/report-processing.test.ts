import assert from "node:assert/strict";
import test from "node:test";

import { ReportProcessingService } from "../../../app/dist/service/report-processing.js";
import { criticalVulnerabilitySizeBytes } from "../../../app/dist/domain/critical-vulnerability.js";
import type { FindingStore } from "../../../app/dist/service/ports/finding-store.js";
import type { LogFields, Logger } from "../../../app/dist/service/ports/logger.js";
import type { ReportReader } from "../../../app/dist/service/ports/report-reader.js";
import { createFinding } from "../helpers/factories.js";

function readerOf(values: Iterable<unknown>): ReportReader {
  return {
    async *readVulnerabilities() {
      yield* values;
    },
  };
}

class RecordingFindingStore implements FindingStore {
  readonly batches: number[] = [];
  readonly scanIds: string[] = [];

  async appendBatch(scanId: string, findings: readonly unknown[]): Promise<void> {
    this.scanIds.push(scanId);
    this.batches.push(findings.length);
  }

  async getPage(): Promise<never> {
    throw new Error("not used");
  }

  async count(): Promise<number> {
    return this.batches.reduce((total, size) => total + size, 0);
  }
}

class RecordingLogger implements Logger {
  readonly entries: Array<{ message: string; fields?: LogFields }> = [];
  debug(message: string, fields?: LogFields): void { this.entries.push({ message, fields }); }
  info(message: string, fields?: LogFields): void { this.entries.push({ message, fields }); }
  warn(message: string, fields?: LogFields): void { this.entries.push({ message, fields }); }
  error(message: string, fields?: LogFields): void { this.entries.push({ message, fields }); }
}

test("filters mixed values and writes exact and partial batches", async () => {
  const critical = Array.from({ length: 1001 }, (_, index) => createFinding({
    VulnerabilityID: `CVE-${index}`,
  }));
  const values: unknown[] = [];
  for (let index = 0; index < critical.length; index += 1) {
    values.push({ Severity: "HIGH" }, null, critical[index]);
  }
  const store = new RecordingFindingStore();
  const logger = new RecordingLogger();
  const service = new ReportProcessingService(readerOf(values), store, logger);

  assert.equal(await service.process("scan-batch", "report.json"), 1001);
  assert.deepEqual(store.batches, [500, 500, 1]);
  assert.ok(store.scanIds.every((scanId) => scanId === "scan-batch"));
  assert.deepEqual(logger.entries.at(-1), {
    message: "report parsing completed",
    fields: { scanId: "scan-batch", stored: 1001, skippedMalformedCritical: 0 },
  });
});

test("flushes batches before the aggregate retained-byte budget is exceeded", async () => {
  const finding = createFinding({ Title: "x".repeat(1024) });
  const findingBytes = criticalVulnerabilitySizeBytes(finding);
  const store = new RecordingFindingStore();
  const service = new ReportProcessingService(
    readerOf(Array.from({ length: 7 }, () => finding)),
    store,
    new RecordingLogger(),
    500,
    findingBytes * 3,
  );

  assert.equal(await service.process("scan-bytes", "report.json"), 7);
  assert.deepEqual(store.batches, [3, 3, 1]);
});

test("does not write empty batches at an exact boundary or for an empty report", async () => {
  for (const count of [0, 500, 1000]) {
    const store = new RecordingFindingStore();
    const service = new ReportProcessingService(
      readerOf(Array.from({ length: count }, () => createFinding())),
      store,
      new RecordingLogger(),
    );
    assert.equal(await service.process("scan-1", "report.json"), count);
    assert.deepEqual(store.batches, count === 0 ? [] : Array(count / 500).fill(500));
  }
});

test("skips and counts malformed CRITICAL records without losing valid findings", async () => {
  const store = new RecordingFindingStore();
  const logger = new RecordingLogger();
  const service = new ReportProcessingService(
    readerOf([
      createFinding(),
      { Severity: "CRITICAL", VulnerabilityID: "missing-fields" },
      { ...createFinding({ VulnerabilityID: "CVE-2" }), FixedVersion: 42 },
      { Severity: "HIGH", VulnerabilityID: "ignored" },
    ]),
    store,
    logger,
  );

  assert.equal(await service.process("scan-1", "report.json"), 1);
  assert.deepEqual(store.batches, [1]);
  assert.deepEqual(logger.entries.at(-1), {
    message: "report parsing completed",
    fields: { scanId: "scan-1", stored: 1, skippedMalformedCritical: 2 },
  });
});

test("rejects a single retained finding that exceeds the batch byte budget", async () => {
  const oversized = createFinding({ Title: "x".repeat(1024) });
  const findingBytes = criticalVulnerabilitySizeBytes(oversized);
  const store = new RecordingFindingStore();
  const service = new ReportProcessingService(
    readerOf([oversized]),
    store,
    new RecordingLogger(),
    500,
    findingBytes - 1,
  );

  await assert.rejects(
    service.process("scan-oversized", "report.json"),
    new RegExp(`retained CRITICAL finding exceeds the ${findingBytes - 1}-byte batch budget`),
  );
  assert.deepEqual(store.batches, []);
});

test("propagates reader failures", async () => {
  const failure = new Error("reader failed");
  const reader: ReportReader = {
    async *readVulnerabilities() {
      yield createFinding();
      throw failure;
    },
  };
  const service = new ReportProcessingService(reader, new RecordingFindingStore(), new RecordingLogger());
  await assert.rejects(service.process("scan-1", "report.json"), failure);
});

test("cancels parsing and finding writes without consuming another report value", async () => {
  const controller = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  let readerFinalized = false;
  let writes = 0;
  const reader: ReportReader = {
    async *readVulnerabilities(_reportPath, signal) {
      receivedSignal = signal;
      try {
        yield createFinding({ VulnerabilityID: "CVE-1" });
        yield createFinding({ VulnerabilityID: "CVE-2" });
      } finally {
        readerFinalized = true;
      }
    },
  };
  const store: FindingStore = {
    async appendBatch(_scanId, _findings, signal) {
      writes += 1;
      assert.equal(signal, controller.signal);
      controller.abort();
    },
    async getPage() { throw new Error("not used"); },
    async count() { throw new Error("not used"); },
  };
  const service = new ReportProcessingService(reader, store, new RecordingLogger(), 1);

  await assert.rejects(
    service.process("scan-abort", "report.json", controller.signal),
    { name: "AbortError" },
  );
  assert.equal(receivedSignal, controller.signal);
  assert.equal(readerFinalized, true);
  assert.equal(writes, 1);
});

test("propagates store failures and does not report successful completion", async () => {
  const failure = new Error("store failed");
  const store: FindingStore = {
    async appendBatch() { throw failure; },
    async getPage() { throw new Error("not used"); },
    async count() { throw new Error("not used"); },
  };
  const logger = new RecordingLogger();
  const service = new ReportProcessingService(readerOf([createFinding()]), store, logger);
  await assert.rejects(service.process("scan-1", "report.json"), failure);
  assert.equal(logger.entries.some((entry) => entry.message === "report parsing completed"), false);
});
