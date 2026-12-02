import type { ScanFailure } from "../domain/scan.js";

export class InvalidRepositoryUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRepositoryUrlError";
  }
}

export class ScanFailureError extends Error {
  constructor(
    readonly failure: ScanFailure,
    options?: ErrorOptions,
  ) {
    super(failure.message, options);
    this.name = "ScanFailureError";
  }
}
