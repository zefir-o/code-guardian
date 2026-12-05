import { readFileSync } from "node:fs";

const [logPath, factsPath] = process.argv.slice(2);
if (!logPath || !factsPath) throw new Error("log and facts paths are required");

const entries = readFileSync(logPath, "utf8").trim().split("\n").flatMap((line) => {
  try {
    const value = JSON.parse(line);
    return typeof value === "object" && value !== null ? [value] : [];
  } catch {
    return [];
  }
});
const facts = readFileSync(factsPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const clone = facts.filter((fact) => fact.kind === "clone");
const trivy = facts.filter((fact) => fact.kind === "trivy");
if (clone.length !== 1 || trivy.length !== 1 || clone[0].complete !== true) {
  throw new Error(`expected one complete clone and one Trivy measurement, received ${clone.length} and ${trivy.length}`);
}

function event(message, command) {
  return entries.find((entry) => entry.msg === message && (command === undefined || entry.command === command));
}

function duration(start, end) {
  if (!start || !end || !Number.isFinite(start.time) || !Number.isFinite(end.time)) {
    throw new Error("required lifecycle timing event is missing or malformed");
  }
  const elapsed = end.time - start.time;
  if (!Number.isSafeInteger(elapsed) || elapsed < 0) throw new Error("invalid lifecycle stage duration");
  return elapsed;
}

const cloneStageStart = event("repository clone stage started");
const cloneStart = event("external command started", "git");
const cloneEnd = event("external command completed", "git");
const trivyStart = event("external command started", "trivy");
const trivyEnd = event("external command completed", "trivy");
const reportStart = event("report parsing started");
const reportEnd = event("report parsing completed");
const cleanupStart = event("workspace cleanup started");
const cleanupEnd = event("workspace cleanup completed");
const minimumText = process.env.MIN_CLONE_BYTES ?? "0";
if (!/^[0-9]+$/.test(minimumText)) throw new Error("MIN_CLONE_BYTES must be a nonnegative integer");
const minimumCloneBytes = Number(minimumText);
if (!Number.isSafeInteger(minimumCloneBytes)) throw new Error("MIN_CLONE_BYTES exceeds the safe integer range");
const numericCloneFields = ["apparentBytes", "allocatedBytes", "regularFiles", "directories", "symbolicLinks", "elapsedMs"];
for (const field of numericCloneFields) {
  if (!Number.isSafeInteger(clone[0][field]) || clone[0][field] < 0) throw new Error(`invalid clone ${field}`);
}
if (!Number.isSafeInteger(trivy[0].reportBytes) || trivy[0].reportBytes < 0) throw new Error("invalid reportBytes");
if (!/^[0-9a-f]{40}$/.test(clone[0].revision)) throw new Error("invalid complete clone revision");
if (clone[0].apparentBytes < minimumCloneBytes) {
  throw new Error(`clone is smaller than required: ${clone[0].apparentBytes} < ${minimumCloneBytes}`);
}

console.log(JSON.stringify({
  diagnostics: "large-repository",
  clone: clone[0],
  trivy: trivy[0],
  stageDurationsMs: {
    cloneCommand: duration(cloneStart, cloneEnd),
    cloneStageIncludingFinalSizeCheck: duration(cloneStageStart, trivyStart),
    trivyCommandIncludingReportMeasurement: duration(trivyStart, trivyEnd),
    trivyStageThroughScannerValidation: duration(trivyStart, reportStart),
    reportParsing: duration(reportStart, reportEnd),
    cleanup: duration(cleanupStart, cleanupEnd),
    pipelineThroughCleanup: duration(cloneStageStart, cleanupEnd),
  },
}));
