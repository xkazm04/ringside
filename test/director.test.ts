import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeClock } from "../src/clock.ts";
import { planCalls } from "../src/director/director.ts";
import type { CharacterSheet, WorldEvent } from "../src/protocol/types.ts";
import type { CallPlan } from "../src/rules/types.ts";
import type { GameSnapshot } from "../src/store/types.ts";

const NOW = "2026-12-07T12:00:00.000Z";
const clock = new FakeClock(NOW);

function sheet(id: string, wants = "the cash back"): CharacterSheet {
  return { id, name: id, voice: "dry", language: "en", persona: "fence", wants, facts: [], memory: [], promises: [] };
}

function ev(id: string, urgency: number, extra: Partial<WorldEvent> = {}): WorldEvent {
  return { id, kind: "heist", involved: ["vex"], summary: `event ${id}`, rating: 0, urgency, ...extra };
}

function snap(events: WorldEvent[], sheets: CharacterSheet[] = [sheet("vex")]): GameSnapshot {
  return {
    game_id: "g",
    hello: { game_id: "g", protocol: 1, verbs: [], limits: {} },
    sheets: Object.fromEntries(sheets.map((s) => [s.id, s])),
    events,
    updated_at: NOW,
  };
}

function used(eventId: string, gameId = "g"): CallPlan {
  return { plan_id: "x", game_id: gameId, event_id: eventId, character_id: "vex", goal: "", created_at: NOW, status: "missed" };
}

test("director: empty snapshot -> []", () => {
  assert.deepEqual(planCalls(snap([]), [], clock), []);
  assert.deepEqual(planCalls(snap([ev("a", 3)]), [], clock, 0), []);
});

test("director: builds a planned call with goal, uuid and created_at", () => {
  const [p, ...rest] = planCalls(snap([ev("a", 3, { summary: "the bank job went loud." })]), [], clock);
  assert.equal(rest.length, 0);
  assert.ok(p);
  assert.match(p.plan_id, /^[0-9a-f-]{36}$/);
  assert.equal(p.game_id, "g");
  assert.equal(p.event_id, "a");
  assert.equal(p.character_id, "vex");
  assert.equal(p.status, "planned");
  assert.equal(p.created_at, NOW);
  assert.equal(p.goal, "Tell the player about the bank job went loud (heist); you want: the cash back.");
  assert.equal("blocked_by" in p, false);
});

test("director: expired events are skipped (expires_at <= now)", () => {
  const events = [
    ev("past", 5, { expires_at: "2026-12-07T11:00:00.000Z" }),
    ev("now", 5, { expires_at: NOW }),
    ev("live", 1, { expires_at: "2026-12-07T13:00:00.000Z" }),
  ];
  assert.deepEqual(planCalls(snap(events), [], clock, 5).map((p) => p.event_id), ["live"]);
});

test("director: events with no involved character that has a sheet are skipped; first sheeted id calls", () => {
  const events = [ev("nobody", 5, { involved: ["ghost"] }), ev("both", 1, { involved: ["ghost", "rook", "vex"] })];
  const plans = planCalls(snap(events, [sheet("vex"), sheet("rook")]), [], clock, 5);
  assert.deepEqual(plans.map((p) => [p.event_id, p.character_id]), [["both", "rook"]]);
});

test("director: highest urgency * freshness wins", () => {
  // count 3: freshness oldest 0.667, middle 0.833, newest 1.
  const events = [ev("old5", 5), ev("mid3", 3), ev("new3", 3)];
  // old5 = 3.33, mid3 = 2.5, new3 = 3
  assert.deepEqual(planCalls(snap(events), [], clock, 3).map((p) => p.event_id), ["old5", "new3", "mid3"]);
  assert.deepEqual(planCalls(snap(events), [], clock).map((p) => p.event_id), ["old5"]);
});

test("director: ties go to the earlier expiry (no expiry last)", () => {
  // count 2: older freshness 0.75, newest 1. 4*0.75 = 3 = 3*1.
  const events = [ev("older", 4), ev("newer", 3, { expires_at: "2026-12-07T15:00:00.000Z" })];
  assert.deepEqual(planCalls(snap(events), [], clock, 2).map((p) => p.event_id), ["newer", "older"]);
});

test("director: events already used by an existing plan of this game are skipped (any final status)", () => {
  const events = [ev("a", 5), ev("b", 1), ev("c", 2), ev("d", 2)];
  const existing = [
    used("a"),
    { ...used("c"), status: "blocked" as const, blocked_by: "stopped" as const },
    { ...used("d"), status: "blocked" as const, blocked_by: "no_event" as const },
    used("b", "other_game"),
  ];
  assert.deepEqual(planCalls(snap(events), existing, clock, 5).map((p) => p.event_id), ["b"]);
});

test("director: a plan blocked by a transient rule is retried (same plan), not re-minted", () => {
  const blocked = (id: string, planId: string, by: CallPlan["blocked_by"], createdAt = NOW): CallPlan => ({
    ...used(id), plan_id: planId, status: "blocked", ...(by !== undefined ? { blocked_by: by } : {}), created_at: createdAt,
  });
  const events = [ev("a", 5), ev("b", 4), ev("c", 3), ev("d", 2), ev("e", 1)];
  const existing = [
    blocked("a", "pa", "outside_hours"),
    blocked("b", "pb", "unverified_number"),
    blocked("c", "pc", "daily_limit"),
    blocked("d", "pd", "silenced_after_miss"),
    blocked("e", "pe", "outside_hours", "2026-12-06T11:59:00.000Z"), // past the 24 h window
  ];
  const plans = planCalls(snap(events), existing, clock, 10);
  assert.deepEqual(plans.map((p) => p.plan_id), ["pa", "pb", "pc", "pd"]);
  assert.ok(plans.every((p) => p.status === "blocked"));
  // an expired event is not retried
  const expired = [ev("a", 5, { expires_at: NOW })];
  assert.deepEqual(planCalls(snap(expired), [blocked("a", "pa", "outside_hours")], clock), []);
});

test("director: never plans an event without an id", () => {
  assert.deepEqual(planCalls(snap([ev("", 5)]), [], clock), []);
});
