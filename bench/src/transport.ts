import type { CorpusCase } from "./corpus.js";

export interface BenchmarkHttpResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface BenchmarkTransport {
  submit(testCase: CorpusCase, signal: AbortSignal): Promise<BenchmarkHttpResponse>;
  poll(scanId: string, signal: AbortSignal): Promise<BenchmarkHttpResponse>;
  health(signal: AbortSignal): Promise<BenchmarkHttpResponse>;
}

export class HttpBenchmarkTransport implements BenchmarkTransport {
  public constructor(
    private readonly target: string,
    private readonly bearerToken?: string,
    private readonly maximumResponseBytes = 16 * 1_048_576,
  ) {}

  public submit(testCase: CorpusCase, signal: AbortSignal): Promise<BenchmarkHttpResponse> {
    return this.request(`/api/scan`, { method: "POST", body: testCase.body, headers: { "content-type": "application/json" } }, signal);
  }

  public poll(scanId: string, signal: AbortSignal): Promise<BenchmarkHttpResponse> {
    return this.request(`/api/scan/${encodeURIComponent(scanId)}`, { method: "GET" }, signal);
  }

  public health(signal: AbortSignal): Promise<BenchmarkHttpResponse> {
    return this.request(`/health`, { method: "GET" }, signal);
  }

  private async request(path: string, init: RequestInit, signal: AbortSignal): Promise<BenchmarkHttpResponse> {
    const headers = new Headers(init.headers);
    if (this.bearerToken !== undefined) headers.set("authorization", `Bearer ${this.bearerToken}`);
    const response = await fetch(`${this.target}${path}`, { ...init, headers, redirect: "error", signal });
    const text = await limitedResponseText(response, this.maximumResponseBytes);
    if (text.length === 0) return { status: response.status, body: null };
    try {
      return { status: response.status, body: JSON.parse(text) as unknown };
    } catch {
      return { status: response.status, body: text.slice(0, 1_000) };
    }
  }
}

async function limitedResponseText(response: Response, maximumBytes: number): Promise<string> {
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > maximumBytes) {
    await response.body?.cancel();
    throw new Error(`Benchmark response exceeds ${maximumBytes} bytes`);
  }
  if (response.body === null) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of response.body) {
    const data = chunk as Uint8Array;
    bytes += data.byteLength;
    if (bytes > maximumBytes) {
      await response.body.cancel();
      throw new Error(`Benchmark response exceeds ${maximumBytes} bytes`);
    }
    text += decoder.decode(data, { stream: true });
  }
  return text + decoder.decode();
}
