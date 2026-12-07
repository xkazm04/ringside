import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_GATE, OBLIQUE_FALLBACK, gateEvent } from "../src/gate/gate.ts";
import type { Rating, WorldEvent } from "../src/protocol/types.ts";

function ev(rating: Rating, oblique?: string): WorldEvent {
  const e: WorldEvent = { id: "e1", kind: "heist", involved: ["vex"], summary: "the bank job went loud", rating, urgency: 3 };
  if (oblique !== undefined) e.oblique = oblique;
  return e;
}

test("gate: rating 0 passes unchanged", () => {
  assert.deepEqual(gateEvent(ev(0)), ev(0));
});

test("gate: rating 1 passes unchanged (oblique kept, summary untouched)", () => {
  assert.deepEqual(gateEvent(ev(1, "the thing")), ev(1, "the thing"));
});

test("gate: rating 2 with oblique is reduced to the oblique text, oblique key removed", () => {
  const out = gateEvent(ev(2, "the thing at the bank"));
  assert.ok(out);
  assert.equal(out.summary, "the thing at the bank");
  assert.equal("oblique" in out, false);
  assert.equal(out.id, "e1");
});

test("gate: rating 2 without oblique falls back to the fixed phrase", () => {
  const out = gateEvent(ev(2));
  assert.ok(out);
  assert.equal(out.summary, OBLIQUE_FALLBACK);
  assert.equal("oblique" in out, false);
});

test("gate: rating 3 is dropped", () => {
  assert.equal(gateEvent(ev(3, "x")), undefined);
  assert.equal(gateEvent(ev(3)), undefined);
});

test("gate: honours a custom config", () => {
  assert.equal(gateEvent(ev(1), { max_rating: 0, oblique_rating: 0 }), undefined);
  assert.equal(gateEvent(ev(3, "x"), { max_rating: 3, oblique_rating: 3 })?.summary, "the bank job went loud");
  assert.deepEqual(DEFAULT_GATE, { max_rating: 1, oblique_rating: 2 });
});

test("gate: never mutates the input and returns a copy", () => {
  const reduced = ev(2, "the thing");
  const passed = ev(0);
  const before = structuredClone(reduced);
  const outR = gateEvent(reduced);
  const outP = gateEvent(passed);
  assert.deepEqual(reduced, before);
  assert.notEqual(outR, reduced);
  assert.notEqual(outP, passed);
  outP!.involved.push("mallory");
  assert.deepEqual(passed.involved, ["vex"]);
});
