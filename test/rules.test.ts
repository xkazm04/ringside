import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeClock } from "../src/clock.ts";
import { FakePhone, FakeSms } from "../src/rules/fakes.ts";
import {
  afterMiss,
  checkOutbound,
  confirmVerification,
  onInbound,
  onSmsReply,
  placeOutbound,
  recordPlaced,
  startVerification,
} from "../src/rules/outbound.ts";
import { defaultLedger } from "../src/rules/types.ts";
import type { CallPlan, OutboundLedger } from "../src/rules/types.ts";
import { MemoryStore } from "../src/store/memory_store.ts";

const NUM = "+420600000001";
// December: Europe/Prague is UTC+1. 12:00Z = 13:00 local, inside the default 10:00-21:00 window.
const NOON = "2026-12-07T12:00:00.000Z";

function plan(id = "p1", eventId = "e1"): CallPlan {
  return { plan_id: id, game_id: "g", event_id: eventId, character_id: "vex", goal: "g", created_at: NOON, status: "planned" };
}

function ready(patch: Partial<OutboundLedger> = {}): OutboundLedger {
  return { ...defaultLedger("pl"), verified_numbers: [NUM], ...patch };
}

function blockedBy(l: OutboundLedger, at: string, p = plan(), number = NUM): string | undefined {
  const v = checkOutbound(l, p, number, new FakeClock(at));
  return v.allowed ? undefined : v.rule;
}

test("rules: a verified, quiet, in-hours, under-limit call is allowed", () => {
  assert.deepEqual(checkOutbound(ready(), plan(), NUM, new FakeClock(NOON)), { allowed: true });
});

test("rules: stopped blocks first (before every other rule)", () => {
  const l = ready({ stopped: true, verified_numbers: [], silenced_until_inbound: true });
  assert.equal(blockedBy(l, "2026-12-07T03:00:00Z", plan("p1", "")), "stopped");
});

test("rules: no_event blocks a plan without event_id", () => {
  assert.equal(blockedBy(ready({ verified_numbers: [] }), NOON, plan("p1", "")), "no_event");
});

test("rules: unverified_number blocks a number not in the ledger", () => {
  assert.equal(blockedBy(ready(), NOON, plan(), "+420600000999"), "unverified_number");
  assert.equal(blockedBy(defaultLedger("pl"), NOON), "unverified_number");
});

test("rules: silenced_after_miss blocks until the player calls in", () => {
  const l = ready({ silenced_until_inbound: true, sms_after_miss_sent: true });
  assert.equal(blockedBy(l, NOON), "silenced_after_miss");
  const back = onInbound(l);
  assert.equal(back.silenced_until_inbound, false);
  assert.equal(back.sms_after_miss_sent, false);
  assert.equal(blockedBy(back, NOON), undefined);
});

test("rules: outside_hours uses the ledger tz and an exclusive end", () => {
  const l = ready(); // 10:00-21:00 Europe/Prague
  assert.equal(blockedBy(l, "2026-12-07T08:59:00Z"), "outside_hours"); // 09:59 local
  assert.equal(blockedBy(l, "2026-12-07T09:00:00Z"), undefined); // 10:00 local
  assert.equal(blockedBy(l, "2026-12-07T19:59:00Z"), undefined); // 20:59 local
  assert.equal(blockedBy(l, "2026-12-07T20:00:00Z"), "outside_hours"); // 21:00 local, end exclusive
});

test("rules: outside_hours window that wraps midnight (22:00-02:00)", () => {
  const l = ready({ allowed_hours: { start: "22:00", end: "02:00", tz: "Europe/Prague" } });
  assert.equal(blockedBy(l, "2026-12-07T21:00:00Z"), undefined); // 22:00 local
  assert.equal(blockedBy(l, "2026-12-07T23:30:00Z"), undefined); // 00:30 local
  assert.equal(blockedBy(l, "2026-12-08T00:59:00Z"), undefined); // 01:59 local
  assert.equal(blockedBy(l, "2026-12-08T01:00:00Z"), "outside_hours"); // 02:00 local, end exclusive
  assert.equal(blockedBy(l, NOON), "outside_hours"); // 13:00 local
});

test("rules: daily_limit counts calls on today's date in the ledger tz", () => {
  const l = ready({
    calls: [
      { at: "2026-12-07T09:30:00Z", plan_id: "a", answered: true },
      { at: "2026-12-07T10:30:00Z", plan_id: "b", answered: false },
    ],
  });
  assert.equal(blockedBy(l, NOON), "daily_limit");
  assert.equal(blockedBy({ ...l, max_calls_per_day: 3 }, NOON), undefined);
});

test("rules: daily_limit day boundary is Prague midnight, not UTC midnight", () => {
  const allDay = { start: "00:00", end: "23:59", tz: "Europe/Prague" };
  // Two calls at 23:30 Prague on Dec 7 (22:30Z). At 00:30 Prague Dec 8 (23:30Z, still Dec 7 in UTC) it is a new day.
  const l = ready({
    allowed_hours: allDay,
    calls: [
      { at: "2026-12-07T22:30:00Z", plan_id: "a", answered: false },
      { at: "2026-12-07T22:31:00Z", plan_id: "b", answered: false },
    ],
  });
  assert.equal(blockedBy(l, "2026-12-07T22:45:00Z"), "daily_limit"); // 23:45 Prague, same local day
  assert.equal(blockedBy(l, "2026-12-07T23:30:00Z"), undefined); // 00:30 Prague, next local day
  // Two calls at 00:30 Prague Dec 8 (23:30Z Dec 7) still count on Dec 8 after UTC midnight.
  const m = ready({
    allowed_hours: allDay,
    calls: [
      { at: "2026-12-07T23:30:00Z", plan_id: "a", answered: false },
      { at: "2026-12-07T23:31:00Z", plan_id: "b", answered: false },
    ],
  });
  assert.equal(blockedBy(m, "2026-12-08T09:00:00Z"), "daily_limit");
});

test("rules: one SMS after two consecutive misses, then silence", async () => {
  const sms = new FakeSms();
  let l = ready();
  l = await afterMiss(l, sms, NUM, "Call me back.");
  l = await afterMiss(l, sms, NUM, "Call me back!!");
  assert.deepEqual(sms.sent, [{ number: NUM, text: "Call me back." }]);
  assert.equal(l.sms_after_miss_sent, true);
  assert.equal(l.silenced_until_inbound, true);
  // After the player calls in, a later miss earns one SMS again.
  l = await afterMiss(onInbound(l), sms, NUM, "again");
  assert.equal(sms.sent.length, 2);
});

test("rules: afterMiss never texts a stopped player", async () => {
  const sms = new FakeSms();
  const l = await afterMiss(ready({ stopped: true }), sms, NUM, "hi");
  assert.equal(sms.sent.length, 0);
  assert.equal(l.silenced_until_inbound, true);
});

test("rules: STOP then START (carrier keywords, trimmed, any case)", () => {
  const start = ready();
  const stopped = onSmsReply(start, "  stop \n");
  assert.equal(stopped.stopped, true);
  assert.equal(start.stopped, false, "input not mutated");
  assert.equal(blockedBy(stopped, NOON), "stopped");
  for (const w of ["STOPALL", "Unsubscribe", "cancel", "END", "quit"]) assert.equal(onSmsReply(start, w).stopped, true, w);
  assert.equal(onSmsReply(start, "please stop calling").stopped, false, "only the bare keyword");
  const restarted = onSmsReply(stopped, "Start");
  assert.equal(restarted.stopped, false);
  assert.equal(onSmsReply(stopped, "UNSTOP").stopped, false);
  assert.equal(blockedBy(restarted, NOON), undefined);
});

test("rules: verification code is 6 digits and confirms before expiry", () => {
  const clock = new FakeClock(NOON);
  const { ledger, code } = startVerification(defaultLedger("pl"), NUM, clock, () => 0.000042);
  assert.equal(code, "000042");
  assert.equal(ledger.pending_verification?.expires_at, "2026-12-07T12:10:00.000Z");
  assert.match(startVerification(defaultLedger("pl"), NUM, clock).code, /^\d{6}$/);
  clock.advanceMinutes(9);
  const wrong = confirmVerification(ledger, "123456", clock);
  assert.equal(wrong.verified, false);
  assert.ok(wrong.ledger.pending_verification, "a wrong code keeps the pending verification");
  const ok = confirmVerification(ledger, code, clock);
  assert.equal(ok.verified, true);
  assert.deepEqual(ok.ledger.verified_numbers, [NUM]);
  assert.equal(ok.ledger.pending_verification, undefined);
  assert.deepEqual(ledger.verified_numbers, [], "input not mutated");
});

test("rules: verification expires after 10 minutes", () => {
  const clock = new FakeClock(NOON);
  const { ledger, code } = startVerification(defaultLedger("pl"), NUM, clock, () => 0.5);
  clock.advanceMinutes(10);
  const late = confirmVerification(ledger, code, clock);
  assert.equal(late.verified, false);
  assert.deepEqual(late.ledger.verified_numbers, []);
  assert.equal(late.ledger.pending_verification, undefined);
});

test("rules: recordPlaced appends once per plan and updates answered", () => {
  const clock = new FakeClock(NOON);
  const l0 = ready();
  const l1 = recordPlaced(l0, plan(), false, clock);
  const l2 = recordPlaced(l1, plan(), true, clock);
  assert.deepEqual(l2.calls, [{ at: "2026-12-07T12:00:00.000Z", plan_id: "p1", answered: true }]);
  assert.equal(l0.calls.length, 0);
});

test("rules: placeOutbound rings when allowed and persists plan + ledger", async () => {
  const store = new MemoryStore();
  store.putLedger("pl", ready());
  const phone = new FakePhone();
  const p = plan();
  const out = await placeOutbound({ store, phone, clock: new FakeClock(NOON), playerId: "pl", number: NUM }, p);
  assert.equal(out.status, "ringing");
  assert.equal(phone.rings.length, 1);
  assert.equal(store.getPlan("p1")?.status, "ringing");
  assert.equal(store.getLedger("pl")?.calls.length, 1);
});

test("rules: placeOutbound blocks, records blocked_by, and never rings", async () => {
  const store = new MemoryStore();
  const phone = new FakePhone();
  const out = await placeOutbound({ store, phone, clock: new FakeClock(NOON), playerId: "pl", number: NUM }, plan());
  assert.equal(out.status, "blocked");
  assert.equal(out.blocked_by, "unverified_number");
  assert.equal(phone.rings.length, 0);
  assert.equal(store.getPlan("p1")?.blocked_by, "unverified_number");
  assert.deepEqual(store.getLedger("pl"), defaultLedger("pl"));
});

test("verification is discarded after 5 wrong codes, even before expiry", () => {
  const clock = new FakeClock("2026-12-07T12:00:00Z");
  let { ledger } = startVerification(defaultLedger("pl"), NUM, clock, () => 0.5);
  for (let i = 0; i < 4; i++) ledger = confirmVerification(ledger, "000001", clock).ledger;
  assert.equal(ledger.pending_verification?.attempts, 4);
  ledger = confirmVerification(ledger, "000001", clock).ledger;
  assert.equal(ledger.pending_verification, undefined);
  assert.equal(confirmVerification(ledger, "500000", clock).verified, false);
});
