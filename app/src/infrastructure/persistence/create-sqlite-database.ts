import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { SqliteDatabase } from "./sqlite-store-client.js";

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

export function createSqliteDatabase(databaseUrl?: string): SqliteDatabase {
  const resolved = resolveApplicationDatabaseUrl(databaseUrl);
  return new SqliteDatabase(new DatabaseSync(resolved.slice("file:".length), {
    enableForeignKeyConstraints: true,
  }));
}
