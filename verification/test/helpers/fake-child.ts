import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import type { CommandChild } from "../../../app/dist/infrastructure/process/run-command.js";

export class FakeChild extends EventEmitter implements CommandChild {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killSignals: NodeJS.Signals[] = [];
  killed = false;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killSignals.push(signal);
    this.killed = true;
    return true;
  }

  close(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }

  failToSpawn(error: Error): void {
    this.emit("error", error);
  }
}
