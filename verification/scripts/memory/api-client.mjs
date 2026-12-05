import { writeFile } from "node:fs/promises";

const baseUrl = process.env.API_BASE_URL ?? "http://127.0.0.1:3000";
const repositoryUrl = process.env.REPOSITORY_URL ?? "https://github.com/OWASP/NodeGoat";
const resultPath = process.env.API_RESULT_PATH ?? "/tmp/code-guardian-api-evidence.json";
const scanCount = Number(process.env.SCAN_COUNT ?? 2);
const timeoutMs = Number(process.env.API_TIMEOUT_MS ?? 40 * 60 * 1000);
const pageLimit = Number(process.env.API_PAGE_LIMIT ?? 500);
const maxPageBytes = 2 * 1024 * 1024;
if (!Number.isInteger(scanCount) || scanCount < 1 || scanCount > 10) {
  throw new Error("SCAN_COUNT must be an integer between 1 and 10");
}
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
  throw new Error("API_TIMEOUT_MS must be a positive safe integer");
}
if (!Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 500) {
  throw new Error("API_PAGE_LIMIT must be an integer between 1 and 500");
}

function assertDeadline(deadline) {
  if (Date.now() >= deadline) throw new Error("API operation deadline exceeded");
}

async function abortable(operation, signal) {
  signal.throwIfAborted();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("API operation aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function withDeadline(deadline, operation) {
  assertDeadline(deadline);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("API operation deadline exceeded")), deadline - Date.now());
  try {
    return await operation(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) throw new Error("API operation deadline exceeded", { cause: error });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readBoundedJson(response, signal) {
  if (!response.body) throw new Error("API response has no body");
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await abortable(reader.read(), signal);
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxPageBytes) {
      void reader.cancel("API response exceeded transport byte limit").catch(() => undefined);
      throw new Error(`API response exceeded ${maxPageBytes} response bytes`);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
}

async function submit() {
  const started = performance.now();
  const deadline = Date.now() + Math.min(timeoutMs, 2000);
  const body = await withDeadline(deadline, async (signal) => {
    const response = await fetch(`${baseUrl}/api/scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repositoryUrl }),
      signal,
    });
    const body = await readBoundedJson(response, signal);
    if (response.status !== 202) {
      throw new Error(`unexpected submission response: ${response.status} ${JSON.stringify(body)}`);
    }
    return body;
  });
  const elapsedMs = Math.round(performance.now() - started);
  if (body.status !== "Queued" || typeof body.scanId !== "string") {
    throw new Error(`unexpected submission response: ${JSON.stringify(body)}`);
  }
  if (elapsedMs > 2000) throw new Error(`submission was not immediate: ${elapsedMs} ms`);
  return { scanId: body.scanId, status: body.status, elapsedMs };
}

async function getPage(scanId, cursor, deadline) {
  assertDeadline(deadline);
  return withDeadline(deadline, async (signal) => {
    const query = new URLSearchParams({ limit: String(pageLimit) });
    if (cursor !== undefined) query.set("cursor", cursor);
    const response = await fetch(`${baseUrl}/api/scan/${scanId}?${query}`, { signal });
    const body = await readBoundedJson(response, signal);
    if (!response.ok) throw new Error(`status request failed: ${response.status} ${JSON.stringify(body)}`);
    return body;
  });
}

function validatePage(scanId, body) {
  if (body.scanId !== scanId || !Array.isArray(body.criticalVulnerabilities)) {
    throw new Error("finished result has an invalid bounded finding page");
  }
  if (body.criticalVulnerabilities.length > pageLimit) throw new Error("finding page exceeds the requested limit");
  if (!body.criticalVulnerabilities.every((finding) => finding.Severity === "CRITICAL")) {
    throw new Error("finished result contains a non-CRITICAL finding");
  }
  return body.criticalVulnerabilities.length;
}

async function waitForCompletion(scanId) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let body = await getPage(scanId, undefined, deadline);
    if (body.status === "Failed") throw new Error(`scan ${scanId} failed: ${JSON.stringify(body)}`);
    if (body.status === "Finished") {
      let criticalCount = validatePage(scanId, body);
      let pageCount = 1;
      let cursor = body.nextCursor ?? undefined;
      while (cursor !== undefined) {
        assertDeadline(deadline);
        if (typeof cursor !== "string" || !/^[0-9]+$/.test(cursor)) throw new Error("invalid nextCursor");
        body = await getPage(scanId, cursor, deadline);
        if (body.status !== "Finished") throw new Error("scan status changed while reading finding pages");
        if ((body.nextCursor ?? undefined) === cursor) throw new Error("finding cursor did not advance");
        criticalCount += validatePage(scanId, body);
        pageCount += 1;
        if (pageCount > 100000 || !Number.isSafeInteger(criticalCount)) throw new Error("finding pagination bound exceeded");
        cursor = body.nextCursor ?? undefined;
      }
      if (criticalCount === 0 && process.env.ALLOW_ZERO_CRITICAL !== "true") {
        throw new Error("real scan returned no CRITICAL findings");
      }
      return { scanId, status: body.status, criticalCount, pageCount };
    }
    if (body.status !== "Queued" && body.status !== "Scanning") {
      throw new Error(`unexpected status for ${scanId}: ${body.status}`);
    }
    assertDeadline(deadline);
    await new Promise((resolve) => setTimeout(resolve, Math.min(2000, deadline - Date.now())));
  }
  throw new Error(`scan ${scanId} did not finish within ${timeoutMs} ms`);
}

const submissions = [];
for (let index = 0; index < scanCount; index += 1) submissions.push(await submit());
const results = await Promise.all(submissions.map(({ scanId }) => waitForCompletion(scanId)));
const evidence = { repositoryUrl, submissions, results };
await writeFile(resultPath, `${JSON.stringify(evidence)}\n`);
console.log(JSON.stringify(evidence));
