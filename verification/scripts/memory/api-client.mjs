import { writeFile } from "node:fs/promises";

const baseUrl = process.env.API_BASE_URL ?? "http://127.0.0.1:3000";
const repositoryUrl = process.env.REPOSITORY_URL ?? "https://github.com/OWASP/NodeGoat";
const resultPath = process.env.API_RESULT_PATH ?? "/tmp/code-guardian-api-evidence.json";
const scanCount = Number(process.env.SCAN_COUNT ?? 2);
const timeoutMs = Number(process.env.API_TIMEOUT_MS ?? 40 * 60 * 1000);
if (!Number.isInteger(scanCount) || scanCount < 1 || scanCount > 10) {
  throw new Error("SCAN_COUNT must be an integer between 1 and 10");
}

async function submit() {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/api/scan`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repositoryUrl }),
  });
  const body = await response.json();
  const elapsedMs = Math.round(performance.now() - started);
  if (response.status !== 202 || body.status !== "Queued" || typeof body.scanId !== "string") {
    throw new Error(`unexpected submission response: ${response.status} ${JSON.stringify(body)}`);
  }
  if (elapsedMs > 2000) throw new Error(`submission was not immediate: ${elapsedMs} ms`);
  return { scanId: body.scanId, status: body.status, elapsedMs };
}

async function waitForCompletion(scanId) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/api/scan/${scanId}`);
    const body = await response.json();
    if (!response.ok) throw new Error(`status request failed: ${response.status} ${JSON.stringify(body)}`);
    if (body.status === "Failed") throw new Error(`scan ${scanId} failed: ${JSON.stringify(body)}`);
    if (body.status === "Finished") {
      if (!Array.isArray(body.criticalVulnerabilities)) throw new Error("finished result has no findings array");
      if (body.criticalVulnerabilities.length === 0) throw new Error("real scan returned no CRITICAL findings");
      if (!body.criticalVulnerabilities.every((finding) => finding.Severity === "CRITICAL")) {
        throw new Error("finished result contains a non-CRITICAL finding");
      }
      return { scanId, status: body.status, criticalCount: body.criticalVulnerabilities.length };
    }
    if (body.status !== "Queued" && body.status !== "Scanning") {
      throw new Error(`unexpected status for ${scanId}: ${body.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`scan ${scanId} did not finish within ${timeoutMs} ms`);
}

const submissions = [];
for (let index = 0; index < scanCount; index += 1) submissions.push(await submit());
const results = await Promise.all(submissions.map(({ scanId }) => waitForCompletion(scanId)));
const evidence = { repositoryUrl, submissions, results };
await writeFile(resultPath, `${JSON.stringify(evidence)}\n`);
console.log(JSON.stringify(evidence));
