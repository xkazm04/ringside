import { test } from "node:test";
import assert from "node:assert/strict";
import { statusLines } from "../src/cli/status.ts";
import { FakeClock } from "../src/clock.ts";
import { defaultLedger } from "../src/rules/types.ts";
import type { CallPlan } from "../src/rules/types.ts";
import { MemoryStore } from "../src/store/memory_store.ts";

const plan = (over: Partial<CallPlan>): CallPlan => ({ plan_id: "p1", game_id: "gtai", event_id: "e1", character_id: "fixer", goal: "g", created_at: "2026-12-07T12:00:00.000Z", status: "planned", ...over });

function seeded(): MemoryStore {
  const store = new MemoryStore();
  store.putSnapshot({
    game_id: "gtai",
    hello: { game_id: "gtai", protocol: 1, verbs: [], limits: {} },
    sheets: { fixer: { id: "fixer", name: "Vex", voice: "v", language: "en", persona: "p", wants: "w", facts: [], memory: [], promises: [] } },
    events: [],
    updated_at: "2026-12-07T12:00:00.000Z",
  });
  return store;
}

test("status: characters, outbox count and snapshot time per game; serve not running", () => {
  const store = seeded();
  store.enqueueOutbox("gtai", { v: 1, id: "env1", type: "call_summary", sent_at: "2026-12-07T12:00:00.000Z", body: {} } as never);
  const text = statusLines(store, { clock: new FakeClock("2026-12-08T10:00:00.000Z") }).join("\n");
  assert.match(text, /serve: not running/);
  assert.match(text, /fixer \(Vex\) - ringside call fixer/);
  assert.match(text, /1 envelope\(s\) waiting in the outbox; snapshot updated 2026-12-07T12:00:00.000Z/);
});

test("status: serve running shows pid, port and per-game connection", () => {
  const text = statusLines(seeded(), { clock: new FakeClock("2026-12-08T10:00:00.000Z"), serve: { pid: 42, port: 7000, connected: { gtai: true } } }).join("\n");
  assert.match(text, /serve: running \(pid 42, port 7000\)/);
  assert.match(text, /game gtai, connected;/);
});

test("status: a ringing plan shows when it rang and both commands; retryable blocked plan shows its rule", () => {
  const store = seeded();
  store.putPlan(plan({ plan_id: "p1", status: "ringing", created_at: "2026-12-08T09:00:00.000Z", rang_at: "2026-12-08T09:30:00.000Z" }));
  store.putPlan(plan({ plan_id: "p2", event_id: "e2", status: "blocked", blocked_by: "outside_hours" }));
  store.putPlan(plan({ plan_id: "p3", event_id: "e3", status: "blocked", blocked_by: "stopped" }));
  const text = statusLines(store, { clock: new FakeClock("2026-12-08T10:00:00.000Z") }).join("\n");
  assert.match(text, /p1 fixer \(gtai\) rang 2026-12-08T09:30:00.000Z/);
  assert.match(text, /ringside answer p1/);
  assert.match(text, /ringside miss p1/);
  assert.match(text, /p2 fixer \(gtai\) blocked by outside_hours/);
  assert.doesNotMatch(text, /p3/);
});

test("status: phone lines for the default ledger and for a verified, stopped, silenced one", () => {
  const clock = new FakeClock("2026-12-08T10:00:00.000Z");
  const plain = statusLines(new MemoryStore(), { clock }).join("\n");
  assert.match(plain, /games: none stored yet/);
  assert.match(plain, /number none - ringside phone verify <number>/);
  assert.match(plain, /10:00-21:00 Europe\/Prague; placed today 0\/2/);

  const store = new MemoryStore();
  store.putLedger("default", { ...defaultLedger("default", "UTC"), verified_numbers: ["+420600000001"], stopped: true, silenced_until_inbound: true, calls: [{ at: "2026-12-08T08:00:00.000Z", plan_id: "p1", answered: false }, { at: "2026-12-07T08:00:00.000Z", plan_id: "p0", answered: true }] });
  const set = statusLines(store, { clock }).join("\n");
  assert.match(set, /verified \+420600000001/);
  assert.match(set, /placed today 1\/2/);
  assert.match(set, /stopped: yes/);
  assert.match(set, /silenced until you call in: yes/);
});
