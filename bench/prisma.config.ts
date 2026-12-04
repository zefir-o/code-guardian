import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    url: process.env.BENCHMARK_DATABASE_URL ?? "file:./data/code-guardian-benchmark.db",
  },
});
