import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "../../app/dist/service/ports/logger.js";
import type { SqliteDatabase } from "../../app/dist/infrastructure/persistence/sqlite-store-client.js";
import { runCommand } from "../../app/dist/infrastructure/process/run-command.js";
import { createSqliteDatabase } from "../../app/dist/infrastructure/persistence/create-sqlite-database.js";

const require = createRequire(new URL("../../app/package.json", import.meta.url));
const prismaConfig = fileURLToPath(new URL("../../app/prisma.config.ts", import.meta.url));
const SELF_TEST_DATABASE_PREFIX = "code-guardian-self-test-";

async function applyMigrations(databaseUrl: string, logger: Logger): Promise<void> {
  const prismaCli = require.resolve("prisma/build/index.js");
  await runCommand({
    command: process.execPath,
    args: [prismaCli, "migrate", "deploy", "--config", prismaConfig],
    action: "self-test database migrations",
    timeoutMs: 60_000,
    logger,
    env: {
      CODE_GUARDIAN_DATABASE_URL: databaseUrl,
      NODE_V8_COVERAGE: undefined,
      NODE_OPTIONS: process.platform === "win32"
        ? "--max-old-space-size=56 --max-semi-space-size=1"
        : "--max-old-space-size=48 --max-semi-space-size=1",
    },
  });
}

export async function withTemporarySqliteDatabase<T>(
  logger: Logger,
  work: (database: SqliteDatabase) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), SELF_TEST_DATABASE_PREFIX));
  let database: SqliteDatabase | undefined;
  try {
    const databaseUrl = `file:${join(directory, "self-test.db").replaceAll("\\", "/")}`;
    await applyMigrations(databaseUrl, logger);
    database = createSqliteDatabase(databaseUrl);
    return await work(database);
  } finally {
    try {
      if (database) await database.close();
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
