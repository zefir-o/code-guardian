import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { parser } from "stream-json";
import { pick } from "stream-json/filters/pick.js";
import { streamValues } from "stream-json/streamers/stream-values.js";
import type { ReportReader } from "../../service/ports/report-reader.js";

interface StreamValue {
  value: unknown;
}

const VULNERABILITY_PATH = /^Results\.\d+\.Vulnerabilities\.\d+$/;

export class StreamJsonReportReader implements ReportReader {
  async *readVulnerabilities(reportPath: string): AsyncGenerator<unknown> {
    const values = streamValues.asStream();
    const processing = pipeline(
      createReadStream(reportPath),
      parser.asStream(),
      pick.asStream({ filter: VULNERABILITY_PATH }),
      values,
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
