import { createReadStream } from "node:fs";
import type { Logger } from "pino";
import { parser } from "stream-json";
import { streamArray } from "stream-json/streamers/stream-array.js";
import type { CriticalVulnerability } from "../domain/scan.js";
import type { ScanRepository } from "../persistence/scan-repository.js";

const BATCH_SIZE = 500;

interface JsonToken {
  name: string;
  value?: unknown;
}

interface Frame {
  type: "object" | "array";
  kind: "root" | "results" | "result" | "other";
  pendingKey?: string;
}

interface StreamArrayEntry {
  value: unknown;
}

function findingFromUnknown(value: unknown): CriticalVulnerability | undefined {
  if (typeof value !== "object" || value === null || Reflect.get(value, "Severity") !== "CRITICAL") {
    return undefined;
  }
  const vulnerabilityId = Reflect.get(value, "VulnerabilityID");
  const packageName = Reflect.get(value, "PkgName");
  const installedVersion = Reflect.get(value, "InstalledVersion");
  const fixedVersion = Reflect.get(value, "FixedVersion");
  const title = Reflect.get(value, "Title");
  if (
    typeof vulnerabilityId !== "string" ||
    typeof packageName !== "string" ||
    typeof installedVersion !== "string" ||
    (fixedVersion !== undefined && fixedVersion !== null && typeof fixedVersion !== "string") ||
    (title !== undefined && title !== null && typeof title !== "string")
  ) {
    throw new Error("CRITICAL vulnerability has invalid required Trivy fields");
  }
  return {
    VulnerabilityID: vulnerabilityId,
    PkgName: packageName,
    InstalledVersion: installedVersion,
    FixedVersion: fixedVersion ?? null,
    Title: title ?? null,
    Severity: "CRITICAL",
  };
}

export interface ParseReportInput {
  scanId: string;
  reportPath: string;
}

export async function parseReport(
  input: ParseReportInput,
  repository: ScanRepository,
  logger: Logger,
): Promise<number> {
  logger.info({ scanId: input.scanId, reportPath: input.reportPath }, "report parsing started");
  const source = createReadStream(input.reportPath);
  const tokens = source.pipe(parser.asStream());
  source.on("error", (error) => tokens.destroy(error));
  const stack: Frame[] = [];
  let activeArray: ReturnType<typeof streamArray.asStream> | undefined;
  let nestedArrayDepth = 0;
  let batch: CriticalVulnerability[] = [];
  let stored = 0;

  try {
    for await (const rawToken of tokens) {
      const token = rawToken as JsonToken;
      if (activeArray) {
        activeArray.write(token);
        if (token.name === "startArray") nestedArrayDepth += 1;
        if (token.name === "endArray") {
          nestedArrayDepth -= 1;
          if (nestedArrayDepth === 0) {
            activeArray.end();
            activeArray = undefined;
          }
        }
        if (batch.length >= BATCH_SIZE) {
          const findings = batch;
          batch = [];
          await repository.insertVulnerabilities(input.scanId, findings);
          stored += findings.length;
        }
        continue;
      }

      const current = stack.at(-1);
      if (token.name === "keyValue" && current?.type === "object") {
        current.pendingKey = String(token.value);
        continue;
      }
      if (token.name === "startArray") {
        if (current?.kind === "result" && current.pendingKey === "Vulnerabilities") {
          current.pendingKey = undefined;
          nestedArrayDepth = 1;
          const vulnerabilityArray = streamArray.asStream();
          vulnerabilityArray.on("data", (entry: StreamArrayEntry) => {
            const finding = findingFromUnknown(entry.value);
            if (finding) batch.push(finding);
          });
          vulnerabilityArray.on("error", (error: Error) => tokens.destroy(error));
          activeArray = vulnerabilityArray;
          activeArray.write(token);
          if (batch.length >= BATCH_SIZE) {
            const findings = batch;
            batch = [];
            await repository.insertVulnerabilities(input.scanId, findings);
            stored += findings.length;
          }
          continue;
        }
        const isResults = stack.length === 1 && current?.kind === "root" && current.pendingKey === "Results";
        if (current) current.pendingKey = undefined;
        stack.push({ type: "array", kind: isResults ? "results" : "other" });
        continue;
      }
      if (token.name === "startObject") {
        const kind = current?.type === "array" && current.kind === "results" ? "result" : "other";
        if (current) current.pendingKey = undefined;
        stack.push({ type: "object", kind: stack.length === 0 ? "root" : kind });
        continue;
      }
      if (token.name === "endObject" || token.name === "endArray") {
        stack.pop();
        continue;
      }
      if (
        current?.type === "object" &&
        ["stringValue", "numberValue", "trueValue", "falseValue", "nullValue"].includes(token.name)
      ) {
        current.pendingKey = undefined;
      }

      if (batch.length >= BATCH_SIZE) {
        const findings = batch;
        batch = [];
        await repository.insertVulnerabilities(input.scanId, findings);
        stored += findings.length;
      }
    }
    if (batch.length > 0) {
      await repository.insertVulnerabilities(input.scanId, batch);
      stored += batch.length;
    }
    logger.info({ scanId: input.scanId, stored }, "report parsing completed");
    return stored;
  } finally {
    source.destroy();
    tokens.destroy();
    activeArray?.destroy();
  }
}
