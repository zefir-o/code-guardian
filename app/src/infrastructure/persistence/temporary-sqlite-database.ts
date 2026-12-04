import { createRequire } from "node:module";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { Logger } from "../../service/ports/logger.js";
import { runCommand } from "../process/run-command.js";
import { createPrismaClient } from "./create-prisma-client.js";

const require = createRequire(import.meta.url);
const SELF_TEST_DATABASE_PREFIX = "code-guardian-self-test-";

async function applyMigrations(databaseUrl: string, logger: Logger): Promise<void> {
  const migrationsRoot = resolve("prisma/migrations");
  const migrations = await readdir(migrationsRoot, { withFileTypes: true });
  const migrationDirectories = migrations
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  if (migrationDirectories.length === 0) throw new Error("no Prisma migrations found");

  const prismaCli = require.resolve("prisma/build/index.js");
  for (const migration of migrationDirectories) {
    await runCommand({
      command: process.execPath,
      args: [
        prismaCli,
        "db",
        "execute",
        "--file",
        join(migrationsRoot, migration, "migration.sql"),
      ],
      action: `self-test database migration ${migration}`,
      timeoutMs: 60_000,
      logger,
      env: {
        CODE_GUARDIAN_DATABASE_URL: databaseUrl,
        NODE_OPTIONS: "--max-old-space-size=48 --max-semi-space-size=1",
      },
    });
  }
}

export async function withTemporarySqliteDatabase<T>(
  logger: Logger,
  work: (prisma: PrismaClient) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), SELF_TEST_DATABASE_PREFIX));
  let prisma: PrismaClient | undefined;
  try {
    const databaseUrl = `file:${join(directory, "self-test.db").replaceAll("\\", "/")}`;
    await applyMigrations(databaseUrl, logger);
    prisma = createPrismaClient(databaseUrl);
    return await work(prisma);
  } finally {
    try {
      if (prisma) await prisma.$disconnect();
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
