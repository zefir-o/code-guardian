import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";

export type PrismaStoreClient = PrismaClient | Prisma.TransactionClient;

interface ClientLock {
  active: boolean;
  readonly waiters: Array<() => void>;
}

const clientLocks = new WeakMap<PrismaClient, ClientLock>();

/**
 * Better SQLite uses one connection for root-client operations and interactive
 * transactions. Serialize root operations with ScanUnitOfWork so they cannot
 * accidentally join an unrelated open transaction or read its uncommitted state.
 */
export async function runRootStoreOperation<T>(
  prisma: PrismaClient,
  operation: () => Promise<T>,
): Promise<T> {
  let lock = clientLocks.get(prisma);
  if (!lock) {
    lock = { active: false, waiters: [] };
    clientLocks.set(prisma, lock);
  }
  if (lock.active) {
    await new Promise<void>((resolve) => lock.waiters.push(resolve));
  }
  lock.active = true;
  try {
    return await operation();
  } finally {
    const next = lock.waiters.shift();
    if (next) {
      next();
    } else {
      lock.active = false;
      clientLocks.delete(prisma);
    }
  }
}

function isRootClient(prisma: PrismaStoreClient): prisma is PrismaClient {
  return "$transaction" in prisma;
}

export async function runStoreOperation<T>(
  prisma: PrismaStoreClient,
  operation: (client: PrismaStoreClient) => Promise<T>,
): Promise<T> {
  if (isRootClient(prisma)) {
    return runRootStoreOperation(prisma, () => operation(prisma));
  }
  return operation(prisma);
}
