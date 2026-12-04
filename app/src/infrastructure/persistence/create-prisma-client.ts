import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "../../generated/prisma/client.js";

const applicationRoot = fileURLToPath(new URL("../../../", import.meta.url));

export function resolveApplicationDatabaseUrl(value?: string): string {
  const databaseUrl = value
    ?? process.env.CODE_GUARDIAN_DATABASE_URL
    ?? "file:./data/code-guardian.db";
  if (!databaseUrl.startsWith("file:")) {
    throw new Error("Application database URL must start with file:");
  }
  const path = databaseUrl.slice("file:".length);
  if (path.length === 0 || databaseUrl.includes("?")) {
    throw new Error("Application database URL must name a SQLite file without query parameters");
  }
  const windowsPath = /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
  const absolutePath = isAbsolute(windowsPath) ? windowsPath : resolve(applicationRoot, windowsPath);
  return `file:${absolutePath.replaceAll("\\", "/")}`;
}

export function createPrismaClient(databaseUrl?: string): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaBetterSqlite3(
      { url: resolveApplicationDatabaseUrl(databaseUrl) },
      { timestampFormat: "unixepoch-ms" },
    ),
  });
}
