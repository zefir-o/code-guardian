import { pino, type Logger } from "pino";

export function createLogger(level: string): Logger {
  return pino(
    {
      level,
      base: { service: "code-guardian" },
    },
    pino.destination({ dest: 1, sync: true }),
  );
}
