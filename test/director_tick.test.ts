import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeClock } from "../src/clock.ts";
import { directorTick, planNow } from "../src/call/plans.ts";
import type { CharacterSheet, WorldEvent } from "../src/protocol/types.ts";
import { FakePhone } from "../src/rules/fakes.ts";
import { defaultLedger } from "../src/rules/types.ts";
import { MemoryStore } from "../src/store/memory_store.ts";

const NUMBER = "+420777000111";
const PLAYER = "p1";

const vex: CharacterSheet = { id: "vex", name: "Vex", voice: "dry", language: "en", persona: "fence", wants: "the cash back", facts: [], memory: [], promises: [] };

function event(id: string, extra: Partial<WorldEvent> = {}): WorldEvent {
  return { id, kind: "heist", involved: ["vex"], summary: `event ${id}`, rating: 0, urgency: 3, ...extra };
}

function setup(start: string, events: WorldEvent[], verified = true) {
  const clock = new FakeClock(start);
  const store = new MemoryStore();
  const phone = new FakePhone();
  store.putSnapshot({ game_id: "g", hello: { game_id: "g", protocol: 1, verbs: [], limits: {} }, sheets: { vex }, events, updated_at: start });
  if (verified) store.putLedger(PLAYER, { ...defaultLedger(PLAYER), verified_numbers: [NUMBER] });
  const tick = () => directorTick({ store, phone, clock, playerId: PLAYER });
  return { clock, store, phone, tick };
}

const setLedger = (store: MemoryStore, patch: Partial<ReturnType<typeof defaultLedger>>) =>
  store.putLedger(PLAYER, { ...(store.getLedger(PLAYER) ?? defaultLedger(PLAYER)), ...patch });

test("tick: an event blocked at 23:00 rings the next morning on the same plan", async () => {
  const { clock, store, phone, tick } = setup("2026-12-07T22:00:00.000Z", [event("e1")]); // 23:00 Prague
  const [blocked] = await tick();
  assert.equal(blocked?.status, "blocked");
  assert.equal(blocked?.blocked_by, "outside_hours");
  clock.set("2026-12-08T09:00:00.000Z"); // 10:00 Prague
  assert.equal(planNow(store, clock)[0]?.plan_id, blocked?.plan_id); // the dry run lists the retry
  const [rung] = await tick();
  assert.equal(rung?.plan_id, blocked?.plan_id);
  assert.equal(rung?.status, "ringing");
  assert.equal(rung?.blocked_by, undefined);
  assert.equal(phone.rings.length, 1);
  assert.equal(store.listPlans().length, 1);
  assert.deepEqual(await tick(), []); // now used: ringing plans are final
});

test("tick: an event planned before verification rings on the first tick after it", async () => {
  const { clock, store, phone, tick } = setup("2026-12-07T10:00:00.000Z", [event("e1")], false);
  const [blocked] = await tick();
  assert.equal(blocked?.blocked_by, "unverified_number");
  assert.equal((await tick())[0]?.blocked_by, "unverified_number"); // retried, still blocked, still one plan
  assert.equal(store.listPlans().length, 1);
  setLedger(store, { verified_numbers: [NUMBER] });
  clock.advanceMinutes(5);
  const [rung] = await tick();
  assert.equal(rung?.plan_id, blocked?.plan_id);
  assert.equal(rung?.status, "ringing");
  assert.equal(phone.rings.length, 1);
  assert.equal(store.listPlans().length, 1);
});

test("tick: an expired event's blocked plan is never re-placed", async () => {
  const { clock, store, phone, tick } = setup("2026-12-07T22:00:00.000Z", [event("e1", { expires_at: "2026-12-08T05:00:00.000Z" })]);
  assert.equal((await tick())[0]?.blocked_by, "outside_hours");
  clock.set("2026-12-08T09:00:00.000Z");
  assert.deepEqual(planNow(store, clock), []);
  assert.deepEqual(await tick(), []);
  assert.equal(phone.rings.length, 0);
  assert.equal(store.listPlans()[0]?.status, "blocked");
});

test("tick: an event gone from the snapshot is not retried", async () => {
  const { clock, store, phone, tick } = setup("2026-12-07T22:00:00.000Z", [event("e1")]);
  await tick();
  const snapshot = store.getSnapshot("g")!;
  store.putSnapshot({ ...snapshot, events: [] });
  clock.set("2026-12-08T09:00:00.000Z");
  assert.deepEqual(await tick(), []);
  assert.equal(phone.rings.length, 0);
});

test("tick: past 24 h the plan stays blocked and its event is not re-planned", async () => {
  const { clock, store, phone, tick } = setup("2026-12-07T09:30:00.000Z", [event("e1")], false);
  assert.equal((await tick())[0]?.blocked_by, "unverified_number");
  setLedger(store, { verified_numbers: [NUMBER] });
  clock.set("2026-12-08T09:31:00.000Z"); // 24 h and a minute later, 10:31 Prague
  assert.deepEqual(await tick(), []);
  assert.equal(phone.rings.length, 0);
  assert.equal(store.listPlans().length, 1);
  assert.equal(store.listPlans()[0]?.status, "blocked");
});

test("tick: stopped stays final", async () => {
  const { clock, store, phone, tick } = setup("2026-12-07T10:00:00.000Z", [event("e1")]);
  setLedger(store, { stopped: true });
  assert.equal((await tick())[0]?.blocked_by, "stopped");
  setLedger(store, { stopped: false });
  clock.advanceMinutes(10);
  assert.deepEqual(await tick(), []);
  assert.equal(phone.rings.length, 0);
  assert.equal(store.listPlans().length, 1);
});

test("tick: one placement per game per tick, the better score among retries and new events", async () => {
  const { store, phone, tick } = setup("2026-12-07T10:00:00.000Z", [event("low", { urgency: 1 })], false);
  await tick(); // low blocked (unverified)
  const snapshot = store.getSnapshot("g")!;
  store.putSnapshot({ ...snapshot, events: [...snapshot.events, event("high", { urgency: 5 })] });
  setLedger(store, { verified_numbers: [NUMBER] });
  const first = await tick();
  assert.deepEqual(first.map((p) => p.event_id), ["high"]);
  const second = await tick();
  assert.deepEqual(second.map((p) => [p.event_id, p.status]), [["low", "ringing"]]);
  assert.equal(phone.rings.length, 2);
  assert.equal(store.listPlans().length, 2);
});
