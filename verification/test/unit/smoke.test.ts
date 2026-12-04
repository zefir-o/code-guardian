import assert from "node:assert/strict";
import test from "node:test";

import { criticalVulnerabilityFromUnknown } from "../../../app/dist/domain/critical-vulnerability.js";
import { createFinding, createJob } from "../helpers/factories.js";

test("test harness executes strict TypeScript", () => {
  assert.equal(createJob().status, "Queued");
  assert.equal(createFinding().Severity, "CRITICAL");
  assert.deepEqual(criticalVulnerabilityFromUnknown(createFinding()), createFinding());
});
