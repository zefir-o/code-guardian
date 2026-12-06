import type { DatabaseSync } from "node:sqlite";

export type SqliteInputValue = string | number | bigint | null | Uint8Array;
export type SqliteParameters = readonly SqliteInputValue[];

export interface SqliteChanges {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface SqliteExecutor {
  all<T>(sql: string, parameters?: SqliteParameters): T[];
  get<T>(sql: string, parameters?: SqliteParameters): T | undefined;
  run(sql: string, parameters?: SqliteParameters): SqliteChanges;
  exec(sql: string): void;
}

interface QueueItem {
  operation: () => Promise<unknown> | unknown;
  signal?: AbortSignal;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
}

export class SqliteTransaction implements SqliteExecutor {
  constructor(private readonly database: DatabaseSync) {}

  all<T>(sql: string, parameters: SqliteParameters = []): T[] {
    return this.database.prepare(sql).all(...parameters) as unknown as T[];
  }

  get<T>(sql: string, parameters: SqliteParameters = []): T | undefined {
    return this.database.prepare(sql).get(...parameters) as unknown as T | undefined;
  }

  run(sql: string, parameters: SqliteParameters = []): SqliteChanges {
    return this.database.prepare(sql).run(...parameters);
  }

  exec(sql: string): void {
    this.database.exec(sql);
  }
}

export class SqliteDatabase implements SqliteExecutor {
  private readonly queue: QueueItem[] = [];
  private draining = false;
  private closing = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(private readonly database: DatabaseSync) {
    this.database.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  }

  all<T>(sql: string, parameters: SqliteParameters = []): T[] {
    return new SqliteTransaction(this.database).all<T>(sql, parameters);
  }

  get<T>(sql: string, parameters: SqliteParameters = []): T | undefined {
    return new SqliteTransaction(this.database).get<T>(sql, parameters);
  }

  run(sql: string, parameters: SqliteParameters = []): SqliteChanges {
    return new SqliteTransaction(this.database).run(sql, parameters);
  }

  exec(sql: string): void {
    this.database.exec(sql);
  }

  runExclusive<T>(
    operation: (client: SqliteTransaction) => Promise<T> | T,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closing || this.closed) {
      return Promise.reject(new Error("SQLite database is closed or closing"));
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        operation: () => operation(new SqliteTransaction(this.database)),
        signal,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.drain();
    });
  }

  async transaction<T>(
    work: (transaction: SqliteTransaction) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.runExclusive(async (client) => {
      client.exec("BEGIN IMMEDIATE");
      try {
        const result = await work(client);
        client.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          client.exec("ROLLBACK");
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "SQLite transaction and rollback both failed");
        }
        throw error;
      }
    }, signal);
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.closePromise) return this.closePromise;

    const optimization = this.runExclusive((client) => { client.exec("PRAGMA optimize"); });
    this.closing = true;
    this.closePromise = (async () => {
      const errors: unknown[] = [];
      try {
        await optimization;
      } catch (error) {
        errors.push(error);
      }
      try {
        this.database.close();
      } catch (error) {
        errors.push(error);
      } finally {
        this.closed = true;
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, "SQLite optimization and close both failed");
      }
    })();
    return this.closePromise;
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    void (async () => {
      try {
        while (this.queue.length > 0) {
          const item = this.queue.shift();
          if (!item) continue;
          if (item.signal?.aborted) {
            item.reject(item.signal.reason);
            continue;
          }
          try {
            item.resolve(await item.operation());
          } catch (error) {
            item.reject(error);
          }
        }
      } finally {
        this.draining = false;
        if (this.queue.length > 0) this.drain();
      }
    })();
  }
}

export type SqliteStoreClient = SqliteDatabase | SqliteTransaction;

export async function runStoreOperation<T>(
  client: SqliteStoreClient,
  operation: (client: SqliteTransaction) => Promise<T> | T,
  signal?: AbortSignal,
): Promise<T> {
  if (client instanceof SqliteDatabase) return client.runExclusive(operation, signal);
  return operation(client);
}
