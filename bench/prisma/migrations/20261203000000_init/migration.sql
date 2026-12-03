-- CreateTable
CREATE TABLE "benchmark_runs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "profile" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'Running',
    "corpusVersion" TEXT NOT NULL,
    "seed" TEXT NOT NULL,
    "configJson" TEXT NOT NULL,
    "environmentJson" TEXT NOT NULL DEFAULT '{}',
    "target" TEXT NOT NULL,
    "codeIdentity" TEXT NOT NULL DEFAULT 'unknown',
    "imageIdentity" TEXT NOT NULL DEFAULT 'unknown',
    "runtimeIdentity" TEXT NOT NULL DEFAULT 'unknown',
    "nextOrdinal" INTEGER NOT NULL DEFAULT 0,
    "cycle" INTEGER NOT NULL DEFAULT 0,
    "requested" INTEGER NOT NULL,
    "executed" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "aggregateJson" TEXT NOT NULL DEFAULT '{}',
    "terminalError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "benchmark_cases" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "runId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "category" TEXT NOT NULL,
    "payloadJson" TEXT NOT NULL,
    "expectation" TEXT NOT NULL,
    "httpStatus" INTEGER,
    "scanId" TEXT,
    "scanStatus" TEXT,
    "errorCode" TEXT,
    "latencyMs" REAL,
    "terminalLatencyMs" REAL,
    "correct" BOOLEAN NOT NULL,
    "failureClass" TEXT,
    "skipReason" TEXT,
    "detailsJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "benchmark_cases_runId_fkey" FOREIGN KEY ("runId") REFERENCES "benchmark_runs" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "benchmark_resource_samples" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "runId" TEXT NOT NULL,
    "containerId" TEXT NOT NULL,
    "timestamp" DATETIME NOT NULL,
    "elapsedMs" INTEGER NOT NULL,
    "serviceRssBytes" BIGINT,
    "gitRssBytes" BIGINT,
    "trivyRssBytes" BIGINT,
    "processCount" INTEGER,
    "cgroupCurrentBytes" BIGINT,
    "cgroupPeakBytes" BIGINT,
    "configuredLimit" BIGINT,
    "effectiveLimit" BIGINT,
    "accountingStatus" TEXT NOT NULL,
    "samplerPresent" BOOLEAN NOT NULL DEFAULT true,
    "detailsJson" TEXT NOT NULL DEFAULT '{}',
    CONSTRAINT "benchmark_resource_samples_runId_fkey" FOREIGN KEY ("runId") REFERENCES "benchmark_runs" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "benchmark_cycles" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "runId" TEXT NOT NULL,
    "cycle" INTEGER NOT NULL,
    "summaryJson" TEXT NOT NULL,
    "startedAt" DATETIME NOT NULL,
    "finishedAt" DATETIME NOT NULL,
    CONSTRAINT "benchmark_cycles_runId_fkey" FOREIGN KEY ("runId") REFERENCES "benchmark_runs" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "benchmark_runs_createdAt_idx" ON "benchmark_runs"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "benchmark_cases_runId_caseId_key" ON "benchmark_cases"("runId", "caseId");

-- CreateIndex
CREATE INDEX "benchmark_cases_runId_ordinal_idx" ON "benchmark_cases"("runId", "ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "benchmark_resource_samples_runId_containerId_timestamp_key" ON "benchmark_resource_samples"("runId", "containerId", "timestamp");

-- CreateIndex
CREATE INDEX "benchmark_resource_samples_runId_timestamp_idx" ON "benchmark_resource_samples"("runId", "timestamp");

-- CreateIndex
CREATE UNIQUE INDEX "benchmark_cycles_runId_cycle_key" ON "benchmark_cycles"("runId", "cycle");
