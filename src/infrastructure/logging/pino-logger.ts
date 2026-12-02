import { pino, type Logger as PinoBaseLogger } from "pino";
import type { Logger, LogFields } from "../../service/ports/logger.js";

export function createPinoLogger(level: string): PinoBaseLogger {
  return pino(
    {
      level,
      base: { service: "code-guardian" },
    },
    pino.destination({ dest: 1, sync: true }),
  );
}

export class PinoLogger implements Logger {
  constructor(private readonly logger: PinoBaseLogger) {}

  debug(message: string, fields?: LogFields): void {
    this.write("debug", message, fields);
  }

  info(message: string, fields?: LogFields): void {
    this.write("info", message, fields);
  }

  warn(message: string, fields?: LogFields): void {
    this.write("warn", message, fields);
  }

  error(message: string, fields?: LogFields): void {
    this.write("error", message, fields);
  }

  private write(level: "debug" | "info" | "warn" | "error", message: string, fields?: LogFields): void {
    if (fields) {
      this.logger[level](fields, message);
    } else {
      this.logger[level](message);
    }
  }
}
