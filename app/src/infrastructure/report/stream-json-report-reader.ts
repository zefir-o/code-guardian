import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { parser } from "stream-json";
import { pick } from "stream-json/filters/pick.js";
import { streamValues } from "stream-json/streamers/stream-values.js";
import type { ReportReader } from "../../service/ports/report-reader.js";
import { VulnerabilityByteLimiter } from "./vulnerability-byte-limiter.js";

interface StreamValue {
  value: unknown;
}

const VULNERABILITY_PATH = /^Results\.\d+\.Vulnerabilities\.\d+$/;

export class StreamJsonReportReader implements ReportReader {
  constructor(
    private readonly maxVulnerabilityBytes = 1024 ** 2,
    private readonly readChunkBytes = 64 * 1024,
    private readonly maxJsonDepth = 100,
  ) {}

  async *readVulnerabilities(reportPath: string, signal?: AbortSignal): AsyncGenerator<unknown> {
    const values = streamValues.asStream();
    const processing = pipeline(
      createReadStream(reportPath, { highWaterMark: this.readChunkBytes }),
      new VulnerabilityByteLimiter(this.maxVulnerabilityBytes, this.maxJsonDepth),
      parser.asStream({ maxPackedLength: this.maxVulnerabilityBytes }),
      pick.asStream({ filter: VULNERABILITY_PATH }),
      values,
      { signal },
    );
    processing.catch(() => undefined);
    let completed = false;
    try {
      for await (const entry of values) yield (entry as StreamValue).value;
      await processing;
      completed = true;
    } finally {
      values.destroy();
      if (!completed) await processing.catch(() => undefined);
    }
  }
}
