import { clearLogs } from "@prisma/debug";
import { Debug } from "@prisma/client/runtime/client";

const HISTORY_CAPACITY = 100;
const flushLog = Debug("code-guardian:history-flush");

/**
 * Prisma 7 records the arguments of every internal debug call (SQL text, bound
 * parameters, compiled query plans) in module-level ring buffers of the last 100
 * entries, even when debug output is disabled. For bulk finding inserts these
 * buffers pin up to 100 batches of data and break the bounded-memory requirement.
 *
 * The adapter-side buffer is cleared directly. The client bundles its own private
 * copy with no clear function, so it is overwritten with small entries instead.
 */
export function releasePrismaDebugHistory(): void {
  clearLogs();
  for (let entry = 0; entry <= HISTORY_CAPACITY; entry += 1) {
    flushLog("-");
  }
}
