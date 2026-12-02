import type { Prisma, PrismaClient } from "@prisma/client";

export type PrismaStoreClient = PrismaClient | Prisma.TransactionClient;
