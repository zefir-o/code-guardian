import { RunMetrics } from "../../benchmark/metrics.js";

const metrics = new RunMetrics();
for (let ordinal = 0; ordinal < 100_000; ordinal += 1) {
  metrics.record({
    caseId: `case-${ordinal}`,
    ordinal,
    category: "synthetic",
    payloadJson: "{}",
    expectation: "http-400-no-job",
    correct: true,
    httpStatus: 400,
    latencyMs: ordinal % 10_000,
  });
}
const snapshot = metrics.snapshot(100_000, 100_000, 0);
console.log(JSON.stringify({ count: snapshot.latency.count, buckets: snapshot.latency.buckets.length, heapUsed: process.memoryUsage().heapUsed }));
