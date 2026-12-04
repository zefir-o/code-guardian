import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";

export type PrismaStoreClient = PrismaClient | Prisma.TransactionClient;
