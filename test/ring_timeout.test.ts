import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeClock } from "../src/clock.ts";
import { expireRinging } from "../src/call/plans.ts";
import { StoreLink } from "../src/call/store_link.ts";
import type { CallSummary } from "../src/protocol/types.ts";
import { FakePhone, FakeSms } from "../src/rules/fakes.ts";
import { placeOutbound } from "../src/rules/outbound.ts";
import { type CallPlan, defaultLedger } from "../src/rules/types.ts";
import { MemoryStore } from "../src/store/memory_store.ts";

const START = "2026-12-08T10:00:00.000Z";
const NUMBER = "+420600000001";

function setup() {
  const clock = new FakeClock(START);
  const store = new MemoryStore();
  store.putLedger("default", { ...defaultLedger("default"), verified_numbers: [NUMBER] });
  const sms = new FakeSms();
  const deps = { store, link: new StoreLink(store, clock), sms, clock, playerId: "default" };
  return { clock, store, sms, deps };
}

const plan = (id: string, extra: Partial<CallPlan> = {}): CallPlan => ({ plan_id: id, game_id: "g", event_id: `e_${id}`, character_id: "vex", goal: "g", created_at: START, status: "ringing", ...extra });
const summaries = (store: MemoryStore) => store.listOutbox("g").filter((e) => e.type === "call_summary").map((e) => e.body as CallSummary);

test("ring: placeOutbound stamps rang_at on a ring and not on a block", async () => {
  const { clock, store } = setup();
  const phone = new FakePhone();
  const base = { store, phone, clock, playerId: "default" };
  const rung = await placeOutbound({ ...base, number: NUMBER }, plan("a", { status: "planned" }));
  assert.equal(rung.status, "ringing");
  assert.equal(rung.rang_at, START);
  const blocked = await placeOutbound({ ...base, number: "+420999" }, plan("b", { status: "planned" }));
  assert.equal(blocked.status, "blocked");
  assert.equal("rang_at" in blocked, false);
});

test("ring: expireRinging keeps a young ring and misses an old one", async () => {
  const { clock, store, deps } = setup();
  store.putPlan(plan("p1", { rang_at: START }));
  clock.set("2026-12-08T10:00:59.000Z");
  assert.deepEqual(await expireRinging(deps, 60), []);
  assert.equal(store.getPlan("p1")!.status, "ringing");
  clock.set("2026-12-08T10:01:00.000Z");
  const out = await expireRinging(deps, 60);
  assert.deepEqual(out.map((o) => [o.plan.plan_id, o.smsSent]), [["p1", true]]);
  assert.equal(store.getPlan("p1")!.status, "missed");
  assert.equal(store.getLedger("default")!.silenced_until_inbound, true);
  assert.deepEqual(await expireRinging(deps, 60), []); // already missed
});

test("ring: two expiries send one SMS and one missed summary each; no rang_at falls back to created_at", async () => {
  const { clock, store, sms, deps } = setup();
  store.putPlan(plan("old")); // no rang_at
  store.putPlan(plan("older", { created_at: "2026-12-01T00:00:00.000Z" }));
  clock.set("2026-12-08T10:05:00.000Z");
  const out = await expireRinging(deps, 60);
  assert.equal(out.length, 2);
  assert.equal(out.filter((o) => o.smsSent).length, 1);
  assert.equal(sms.sent.length, 1);
  assert.deepEqual(summaries(store).map((s) => s.outcome), ["missed", "missed"]);
  assert.deepEqual([store.getPlan("old")!.status, store.getPlan("older")!.status], ["missed", "missed"]);
});
