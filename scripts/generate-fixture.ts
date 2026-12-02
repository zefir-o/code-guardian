import { createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { once } from "node:events";

const outputPath = resolve(process.argv[2] ?? "tmp/trivy-fixture.json");
const sizeMb = Number(process.argv[3] ?? "525");
if (!Number.isFinite(sizeMb) || sizeMb <= 0) {
  throw new Error("Fixture size must be a positive number of MiB");
}
const targetBytes = Math.floor(sizeMb * 1024 * 1024);
const output = createWriteStream(outputPath, { encoding: "utf8" });
let bytesWritten = 0;
let findingCount = 0;
let criticalCount = 0;
let resultCount = 0;
const padding = "x".repeat(8192);

async function write(chunk: string): Promise<void> {
  bytesWritten += Buffer.byteLength(chunk);
  if (!output.write(chunk)) {
    await once(output, "drain");
  }
}

await mkdir(dirname(outputPath), { recursive: true });
await write('{"SchemaVersion":2,"ArtifactName":"generated-fixture","Results":[');
while (bytesWritten < targetBytes) {
  if (resultCount > 0) await write(",");
  await write(`{"Target":"fixture-target-${resultCount}","Vulnerabilities":[`);
  for (let index = 0; index < 1000 && bytesWritten < targetBytes; index += 1) {
    const id = findingCount;
    const severity = ["CRITICAL", "HIGH", "MEDIUM", "LOW"][id % 4];
    if (severity === "CRITICAL") criticalCount += 1;
    if (index > 0) await write(",");
    await write(
      JSON.stringify({
        VulnerabilityID: `CVE-FIXTURE-${id}`,
        PkgName: `package-${id % 100}`,
        InstalledVersion: "1.0.0",
        FixedVersion: "1.0.1",
        Title: `Generated ${severity} finding ${id}`,
        Severity: severity,
        Description: padding,
      }),
    );
    findingCount += 1;
  }
  await write("]}");
  resultCount += 1;
}
await write("]}");
output.end();
await once(output, "finish");
const file = await stat(outputPath);
console.log(
  JSON.stringify({ outputPath, bytes: file.size, findingCount, criticalCount, resultCount }),
);
