import { isAbsolute, resolve } from "node:path";

export function resolveBenchmarkDatabaseUrl(value: string, cwd: string = process.cwd()): string {
  if (!value.startsWith("file:")) {
    throw new Error("Benchmark database URL must start with file:");
  }
  const path = value.slice("file:".length);
  if (path.length === 0 || value.includes("?")) {
    throw new Error("Benchmark database URL must name a SQLite file without query parameters");
  }
  const windowsPath = /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
  const absolutePath = isAbsolute(windowsPath) ? windowsPath : resolve(cwd, windowsPath);
  return `file:${absolutePath.replaceAll("\\", "/")}`;
}
