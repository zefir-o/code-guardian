const scenario = process.env.API_CLIENT_MOCK_SCENARIO;
let cursor = 0;

function submission() {
  return Response.json({ scanId: "mock-scan", status: "Queued" }, { status: 202 });
}

globalThis.fetch = async (input, options = {}) => {
  if (scenario === "hang-fetch") {
    return new Promise((_, reject) => {
      const signal = options.signal;
      if (!signal) return;
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }
  if (options.method === "POST") return submission();
  if (scenario === "hang-body") {
    return new Response(new ReadableStream({ pull() { return new Promise(() => undefined); } }), { status: 200 });
  }
  if (scenario === "endless-pages") {
    cursor += 1;
    return Response.json({
      scanId: "mock-scan",
      status: "Finished",
      criticalVulnerabilities: [],
      nextCursor: String(cursor),
    });
  }
  if (scenario === "paged-success") {
    const finalPage = new URL(input).searchParams.has("cursor");
    return Response.json({
      scanId: "mock-scan",
      status: "Finished",
      criticalVulnerabilities: [{ Severity: "CRITICAL" }],
      ...(finalPage ? {} : { nextCursor: "41" }),
    });
  }
  throw new Error(`unknown mock scenario: ${scenario}`);
};
