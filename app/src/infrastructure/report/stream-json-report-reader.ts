import { createReadStream } from "node:fs";
import { PassThrough } from "node:stream";
import { parser } from "stream-json";
import { streamArray } from "stream-json/streamers/stream-array.js";
import type { ReportReader } from "../../service/ports/report-reader.js";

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

export class StreamJsonReportReader implements ReportReader {
  /**
   * Walks parser tokens to select only Results[].Vulnerabilities[]. The stack
   * distinguishes that path from unrelated nested arrays; streamArray then
   * materializes one vulnerability at a time rather than a Results array.
   *
   * The one-entry PassThrough and acknowledgement form a backpressure queue:
   * token production pauses until the consumer requests the next value. The
   * finally block releases that queue and every stream on errors or early exit.
   */
  async *readVulnerabilities(reportPath: string): AsyncGenerator<unknown> {
    const source = createReadStream(reportPath);
    const tokens = source.pipe(parser.asStream());
    const output = new PassThrough({ objectMode: true, highWaterMark: 1 });
    let activeArray: ReturnType<typeof streamArray.asStream> | undefined;
    let acknowledge: (() => void) | undefined;
    let consumerStopped = false;
    source.on("error", (error) => tokens.destroy(error));

    const producer = (async (): Promise<void> => {
      const stack: Frame[] = [];
      let nestedArrayDepth = 0;
      let backpressure: Promise<unknown> | undefined;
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
        } else {
          const current = stack.at(-1);
          if (token.name === "keyValue" && current?.type === "object") {
            current.pendingKey = String(token.value);
          } else if (token.name === "startArray") {
            if (current?.kind === "result" && current.pendingKey === "Vulnerabilities") {
              current.pendingKey = undefined;
              nestedArrayDepth = 1;
              const vulnerabilityArray = streamArray.asStream();
              vulnerabilityArray.on("data", (entry: StreamArrayEntry) => {
                if (consumerStopped) return;
                backpressure = new Promise<void>((resolve) => { acknowledge = resolve; });
                output.write({ value: entry.value });
              });
              vulnerabilityArray.on("error", (error: Error) => tokens.destroy(error));
              activeArray = vulnerabilityArray;
              activeArray.write(token);
            } else {
              const isResults = stack.length === 1 && current?.kind === "root" && current.pendingKey === "Results";
              if (current) current.pendingKey = undefined;
              stack.push({ type: "array", kind: isResults ? "results" : "other" });
            }
          } else if (token.name === "startObject") {
            const kind = current?.type === "array" && current.kind === "results" ? "result" : "other";
            if (current) current.pendingKey = undefined;
            stack.push({ type: "object", kind: stack.length === 0 ? "root" : kind });
          } else if (token.name === "endObject" || token.name === "endArray") {
            stack.pop();
          } else if (
            current?.type === "object" &&
            ["stringValue", "numberValue", "trueValue", "falseValue", "nullValue"].includes(token.name)
          ) {
            current.pendingKey = undefined;
          }
        }
        if (backpressure) {
          const pending = backpressure;
          backpressure = undefined;
          await pending;
        }
      }
      if (!consumerStopped) output.end();
    })().catch((error: unknown) => {
      output.destroy(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });

    try {
      for await (const entry of output) {
        yield (entry as StreamArrayEntry).value;
        acknowledge?.();
        acknowledge = undefined;
      }
      await producer;
    } finally {
      consumerStopped = true;
      acknowledge?.();
      acknowledge = undefined;
      output.destroy();
      source.destroy();
      tokens.destroy();
      activeArray?.destroy();
      await producer.catch(() => undefined);
    }
  }
}
