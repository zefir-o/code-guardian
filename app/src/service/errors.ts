import type { ScanFailure } from "../domain/scan.js";

export class InvalidRepositoryUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRepositoryUrlError";
  }
}

export class ScanSubmissionOverloadError extends Error {
  constructor() {
    super("scan submission backlog is full");
    this.name = "ScanSubmissionOverloadError";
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
