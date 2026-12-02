import { ScanFailureError } from "../../service/errors.js";
import { CommandExecutionError } from "../process/run-command.js";

export function translateScannerCommandError(error: unknown): never {
  if (error instanceof CommandExecutionError) {
    const code = error.reason === "timeout"
      ? "SCAN_TIMEOUT"
      : error.reason === "aborted"
        ? "SCAN_ABORTED"
        : "SCAN_FAILED";
    throw new ScanFailureError({ code, message: error.message }, { cause: error });
  }
  throw error;
}
