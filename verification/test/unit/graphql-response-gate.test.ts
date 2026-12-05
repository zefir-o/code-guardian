import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { FastifyReply } from "../../../app/node_modules/fastify/fastify.js";

import {
  GraphqlResponseGate,
  releaseAfterResponse,
} from "../../../app/dist/controller/graphql-controller.js";

test("GraphQL response timeout destroys first and releases exactly once on close", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const raw = new EventEmitter() as EventEmitter & { destroy: () => void };
  let destroyCalls = 0;
  let releases = 0;
  raw.destroy = () => { destroyCalls += 1; };
  const reply = { raw } as unknown as FastifyReply;
  const controller = new AbortController();
  const onAbort = (): void => { raw.destroy(); };
  controller.signal.addEventListener("abort", onAbort, { once: true });

  const settleExecution = releaseAfterResponse(reply, controller.signal, onAbort, () => { releases += 1; });
  t.mock.timers.tick(29_999);
  assert.equal(destroyCalls, 0);
  assert.equal(releases, 0);
  t.mock.timers.tick(1);
  assert.equal(destroyCalls, 1);
  assert.equal(releases, 0, "the timeout itself must not release the reservation");

  raw.emit("close");
  assert.equal(releases, 0, "early close must not release while execution is still running");
  settleExecution();
  assert.equal(releases, 1);
  raw.emit("finish");
  raw.emit("close");
  assert.equal(releases, 1, "finish and close must share an exactly-once release");
  controller.abort();
  assert.equal(destroyCalls, 1, "completion must remove the request-abort listener");
});

test("GraphQL response gate aborts waiters without leaking weighted capacity", async () => {
  const gate = new GraphqlResponseGate();
  const first = await gate.acquire(12 * 1024 ** 2, undefined);
  const controller = new AbortController();
  const waiting = gate.acquire(12 * 1024 ** 2, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  first();
  const next = await gate.acquire(12 * 1024 ** 2, undefined);
  next();
});
