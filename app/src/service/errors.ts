import type { ScanFailure } from "../domain/scan.js";

export class InvalidRepositoryUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRepositoryUrlError";
  }
}

export class ScanSubmissionOverloadError extends Error {
  constructor(message = "scan submission backlog is full") {
    super(message);
    this.name = "ScanSubmissionOverloadError";
  }
}

export class ScanSubmissionClosedError extends ScanSubmissionOverloadError {
  constructor() {
    super("scan submission is closed for shutdown");
    this.name = "ScanSubmissionClosedError";
  }
}

export class OperationOverloadError extends Error {
  constructor() {
    super("operation backlog is full");
    this.name = "OperationOverloadError";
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
