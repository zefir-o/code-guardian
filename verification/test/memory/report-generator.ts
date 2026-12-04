import { createWriteStream } from "node:fs";
import { once } from "node:events";

export const TOTAL_MEMORY_FINDINGS = 10_001;
export const EXPECTED_MEMORY_CRITICAL = 2_501;

async function writeChunk(output: ReturnType<typeof createWriteStream>, chunk: string): Promise<void> {
  if (!output.write(chunk)) await once(output, "drain");
}

export async function generateMemoryReport(
  reportPath: string,
  onProgress: () => void = () => {},
): Promise<void> {
  const output = createWriteStream(reportPath);
  const ignoredPayload = "x".repeat(128);
  const ignoredResultPayload = "r".repeat(256 * 1024);
  const resultBoundaries = Array.from(
    { length: 289 },
    (_, index) => Math.floor(index * TOTAL_MEMORY_FINDINGS / 288),
  );
  try {
    await writeChunk(output, '{"Results":[');
    for (let resultIndex = 0; resultIndex < resultBoundaries.length - 1; resultIndex += 1) {
      if (resultIndex > 0) await writeChunk(output, ",");
      await writeChunk(output, '{"Vulnerabilities":[');
      const start = resultBoundaries[resultIndex];
      const end = resultBoundaries[resultIndex + 1];
      if (start === undefined || end === undefined) throw new Error("invalid result boundary");
      for (let index = start; index < end; index += 1) {
        const severity = index % 4 === 0
          ? "CRITICAL"
          : index % 4 === 1
            ? "HIGH"
            : index % 4 === 2
              ? "MEDIUM"
              : "LOW";
        const finding = {
          VulnerabilityID: `CVE-MEMORY-${index}`,
          PkgName: `package-${index % 100}`,
          InstalledVersion: "1.0.0",
          FixedVersion: "1.0.1",
          Title: severity === "CRITICAL" && index < 4_000 ? "t".repeat(64 * 1024) : `Finding ${index}`,
          Severity: severity,
          IgnoredPayload: ignoredPayload,
        };
        if (index > start) await writeChunk(output, ",");
        await writeChunk(output, JSON.stringify(finding));
        if (index % 100 === 0) onProgress();
      }
      await writeChunk(output, '],"IgnoredPayload":"');
      await writeChunk(output, ignoredResultPayload);
      await writeChunk(output, '"}');
    }
    await writeChunk(output, "]}");
    output.end();
    await once(output, "finish");
  } finally {
    output.destroy();
  }
}
