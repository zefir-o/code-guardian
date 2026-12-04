import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    url: process.env.CODE_GUARDIAN_DATABASE_URL ?? "file:./data/code-guardian.db",
  },
});
