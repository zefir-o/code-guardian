import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import type {
  CommandChild,
  CommandProcessControl,
  CommandSpawnOptions,
} from "../../../app/dist/infrastructure/process/run-command.js";

export class FakeChild extends EventEmitter implements CommandChild {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killSignals: NodeJS.Signals[] = [];
  killed = false;

  constructor(readonly pid?: number) {
    super();
  }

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

export class FakeProcessControl implements CommandProcessControl {
  readonly kills: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  readonly spawnCalls: Array<{
    command: string;
    args: readonly string[];
    options: CommandSpawnOptions;
  }> = [];
  currentProcessGroupId = 65_535;
  killError?: Error;
  spawnError?: Error;

  constructor(readonly platform: NodeJS.Platform, readonly treeKill = new FakeChild()) {}

  kill(pid: number, signal: NodeJS.Signals): void {
    this.kills.push({ pid, signal });
    if (this.killError) throw this.killError;
  }

  getProcessGroupId(_pid: number): number {
    return this.currentProcessGroupId;
  }

  spawn(command: string, args: readonly string[], options: CommandSpawnOptions): CommandChild {
    this.spawnCalls.push({ command, args, options });
    if (this.spawnError) throw this.spawnError;
    return this.treeKill;
  }
}
