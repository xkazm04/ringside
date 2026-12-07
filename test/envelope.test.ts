import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";
import { FakeClock } from "../src/clock.ts";
import { makeEnvelope, parseEnvelope } from "../src/protocol/envelope.ts";
import { BRIDGE_TO_GAME, type Bodies, GAME_TO_BRIDGE, type MessageType } from "../src/protocol/types.ts";

const clock = new FakeClock("2026-12-07T10:00:00.000Z");

const VALID: Bodies = {
  hello: { game_id: "g", protocol: 1, verbs: [{ verb: "pay", args: { amount: "int" } }, { verb: "refuse", args: {} }], limits: { max_pay_amount: 5 } },
  character_sheet: {
    id: "c", name: "C", voice: "v", language: "en", persona: "p", wants: "w",
    facts: [{ text: "t", source: "s" }], memory: [{ at: "2026-12-07T09:00:00Z", note: "n" }], promises: [{ at: "2026-12-07T09:00:00.000Z", by: "player", text: "t" }],
  },
  world_event: { id: "e", kind: "k", involved: ["c"], summary: "s", rating: 2, urgency: 5, expires_at: "2026-12-08T00:00:00Z" },
  intent_result: { intent_id: "i", accepted: false, reason: "r", new_facts: [] },
  query_result: { query_id: "q", answer: "a" },
  ack: { ids: ["x"] },
  intent: { intent_id: "i", call_id: "call", character_id: "c", verb: "pay", args: { amount: 3, note: "x" }, excerpt: "e", precheck: "pass" },
  call_summary: { call_id: "call", character_id: "c", direction: "inbound", outcome: "hung_up", summary: "s", memory_notes: [], promises: [{ by: "character", text: "t" }], intent_ids: [] },
  query: { query_id: "q", call_id: "call", character_id: "c", question: "?" },
  welcome: { protocol: 1, pending: 0 },
  error: { code: "not_hello", message: "m" },
};

function frame(type: string, body: unknown, patch: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...makeEnvelope("ack", { ids: [] }, clock), type, body, ...patch });
}

function rejects(type: MessageType, body: unknown, why: RegExp): void {
  const r = parseEnvelope(frame(type, body));
  assert.equal(r.ok, false, `expected ${type} ${JSON.stringify(body)} to be rejected`);
  if (!r.ok) assert.match(r.error, why);
}

describe("parseEnvelope", () => {
  it("has a schema file for the envelope and every message type", () => {
    for (const name of ["envelope", ...GAME_TO_BRIDGE, ...BRIDGE_TO_GAME]) {
      assert.ok(existsSync(new URL(`../src/protocol/schemas/${name}.schema.json`, import.meta.url)), name);
    }
  });

  it("accepts a valid envelope of every type and returns it", () => {
    for (const [type, body] of Object.entries(VALID)) {
      const r = parseEnvelope(frame(type, body));
      assert.ok(r.ok, `${type}: ${r.ok ? "" : r.error}`);
      assert.deepEqual(r.envelope.body, body);
      assert.equal(r.envelope.type, type);
    }
  });

  it("rejects frames that are not envelopes", () => {
    assert.deepEqual(parseEnvelope("{nope"), { ok: false, error: "not JSON" });
    for (const raw of ["null", "[]", "3", '"x"']) assert.equal(parseEnvelope(raw).ok, false, raw);
  });

  it("checks v, type, id, sent_at and body at the envelope level", () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ v: 2 }, /^v: must be 1/],
      [{ type: "dance" }, /^type: must be one of/],
      [{ id: "" }, /^id: must not be empty/],
      [{ id: 7 }, /^id: expected string/],
      [{ sent_at: "yesterday" }, /^sent_at: must be an ISO-8601 UTC time/],
      [{ sent_at: "2026-12-07T10:00:00+02:00" }, /^sent_at:/],
      [{ body: [] }, /^body: expected object/],
    ];
    for (const [patch, why] of cases) {
      const r = parseEnvelope(frame("ack", { ids: [] }, patch));
      assert.equal(r.ok, false, JSON.stringify(patch));
      if (!r.ok) assert.match(r.error, why);
    }
    const missing = JSON.parse(frame("ack", { ids: [] })) as Record<string, unknown>;
    delete missing.sent_at;
    assert.deepEqual(parseEnvelope(JSON.stringify(missing)), { ok: false, error: "sent_at: required" });
  });

  it("checks required keys, types, enums and ranges per body type", () => {
    rejects("hello", { ...VALID.hello, verbs: undefined }, /^body\.verbs: required/);
    rejects("hello", { ...VALID.hello, verbs: [{ verb: "pay", args: { amount: "float" } }] }, /^body\.verbs\[0\]\.args\.amount: must be one of/);
    rejects("hello", { ...VALID.hello, limits: { max_pay_amount: 1.5 } }, /^body\.limits\.max_pay_amount: expected integer/);
    rejects("character_sheet", { ...VALID.character_sheet, language: "cs" }, /^body\.language/);
    rejects("character_sheet", { ...VALID.character_sheet, promises: [{ at: "2026-12-07T09:00:00Z", by: "nobody", text: "t" }] }, /promises\[0\]\.by/);
    rejects("world_event", { ...VALID.world_event, rating: 4 }, /^body\.rating: must be <= 3/);
    rejects("world_event", { ...VALID.world_event, rating: -1 }, /^body\.rating: must be >= 0/);
    rejects("world_event", { ...VALID.world_event, rating: 1.5 }, /^body\.rating: expected integer/);
    rejects("world_event", { ...VALID.world_event, urgency: 0 }, /^body\.urgency: must be >= 1/);
    rejects("world_event", { ...VALID.world_event, urgency: 6 }, /^body\.urgency: must be <= 5/);
    rejects("intent_result", { ...VALID.intent_result, accepted: "yes" }, /^body\.accepted: expected boolean/);
    rejects("intent", { ...VALID.intent, precheck: "maybe" }, /^body\.precheck/);
    rejects("intent", { ...VALID.intent, args: { amount: true } }, /^body\.args\.amount/);
    rejects("call_summary", { ...VALID.call_summary, outcome: "lost" }, /^body\.outcome/);
    rejects("error", { ...VALID.error, code: "oops" }, /^body\.code/);
    rejects("welcome", { ...VALID.welcome, pending: -1 }, /^body\.pending/);
    rejects("ack", { ids: [""] }, /^body\.ids\[0\]: must not be empty/);
  });

  it("rejects null for an optional key: optional keys are omitted, never null", () => {
    rejects("hello", { ...VALID.hello, token: null }, /^body\.token: expected string, got null/);
    rejects("world_event", { ...VALID.world_event, oblique: null }, /^body\.oblique: expected string, got null/);
    rejects("character_sheet", { ...VALID.character_sheet, lies_about: null }, /^body\.lies_about/);
  });

  it("tolerates unknown extra keys (forward compatibility)", () => {
    const r = parseEnvelope(frame("world_event", { ...VALID.world_event, mood: null, extra: { a: 1 } }, { trace: "t" }));
    assert.ok(r.ok);
  });

  it("does not take an inherited name for a declared property", () => {
    rejects("hello", { ...VALID.hello, verbs: [{ verb: "pay", args: { constructor: "nope" } }] }, /args\.constructor/);
  });
});
