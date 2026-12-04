import http from "node:http";

const target = process.env.LOAD_TARGET ?? "http://app:3000";
const count = 10_000;
const deadlineMs = Number(process.env.LOAD_TIMEOUT_MS ?? 300_000);
const requestTimeoutMs = 30_000;
let connectionRetries = 0;

async function request(agent, method, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${target}${path}`, {
      agent,
      method,
      headers: body === undefined ? {} : {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
    }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 16 * 1024) {
          req.destroy(new Error("response too large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          resolve({ status: res.statusCode, body: JSON.parse(text) });
        } catch {
          reject(new Error(`invalid response: ${res.statusCode} ${text.slice(0, 200)}`));
        }
      });
    });
    req.setTimeout(requestTimeoutMs, () => req.destroy(new Error(`${method} ${path} timed out`)));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function requestWithRetry(agent, method, path, body) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    try {
      return await request(agent, method, path, body);
    } catch (error) {
      if (error.code !== "ECONNRESET" || Date.now() >= deadline) throw error;
      connectionRetries += 1;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

async function burst(method, path, body) {
  const agent = new http.Agent({ keepAlive: false, maxSockets: count });
  try {
    return await Promise.all(Array.from({ length: count }, () => requestWithRetry(agent, method, path, body)));
  } finally {
    agent.destroy();
  }
}

const submissionBody = JSON.stringify({ repositoryUrl: "https://github.com/OWASP/NodeGoat" });
const seedAgent = new http.Agent({ keepAlive: false, maxSockets: 1 });
const seed = await request(seedAgent, "POST", "/api/scan", submissionBody);
seedAgent.destroy();
if (seed.status !== 202) throw new Error(`seed POST failed: ${JSON.stringify(seed)}`);

const getStarted = Date.now();
const gets = await burst("GET", `/api/scan/${seed.body.scanId}`, undefined);
for (const response of gets) {
  if (response.status !== 200 || response.body.status !== "Queued") {
    throw new Error(`unexpected GET response: ${JSON.stringify(response)}`);
  }
}
const getDurationMs = Date.now() - getStarted;
const getRetries = connectionRetries;
console.error(JSON.stringify({ stage: "GET", count: gets.length, durationMs: getDurationMs, connectionRetries: getRetries }));

const postStarted = Date.now();
const posts = await burst("POST", "/api/scan", submissionBody);
const ids = new Set();
for (const response of posts) {
  if (response.status !== 202 || response.body.status !== "Queued" || typeof response.body.scanId !== "string") {
    throw new Error(`unexpected POST response: ${JSON.stringify(response)}`);
  }
  ids.add(response.body.scanId);
}
if (ids.size !== count) throw new Error(`expected ${count} unique IDs, received ${ids.size}`);
const postDurationMs = Date.now() - postStarted;
console.log(JSON.stringify({
  getCount: gets.length,
  postCount: posts.length,
  uniquePostIds: ids.size,
  getDurationMs,
  postDurationMs,
  getConnectionRetries: getRetries,
  postConnectionRetries: connectionRetries - getRetries,
}));
