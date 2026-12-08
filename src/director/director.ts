import { randomUUID } from "node:crypto";
import type { Clock } from "../clock.ts";
import type { CharacterSheet, WorldEvent } from "../protocol/types.ts";
import type { CallPlan } from "../rules/types.ts";
import type { GameSnapshot } from "../store/types.ts";

interface Candidate {
  event: WorldEvent;
  caller: CharacterSheet;
  score: number;
  expiresMs: number; // +Infinity when the event never expires
  /** A plan blocked by a transient rule, to be placed again instead of minting a new one. */
  retry?: CallPlan;
}

/** Rules that can clear by themselves (time passes, a number gets verified, the player calls in). */
const TRANSIENT_RULES: readonly string[] = ["outside_hours", "unverified_number", "daily_limit", "silenced_after_miss"];
/** A blocked plan is retried for this long after it was made. */
export const RETRY_WINDOW_MS = 24 * 60 * 60_000;

export function isRetryable(plan: CallPlan, nowMs: number): boolean {
  if (plan.status !== "blocked" || plan.blocked_by === undefined || !TRANSIENT_RULES.includes(plan.blocked_by)) return false;
  return nowMs - Date.parse(plan.created_at) < RETRY_WINDOW_MS;
}

/** The first involved character the game has sent a sheet for. */
function pickCaller(event: WorldEvent, sheets: Record<string, CharacterSheet>): CharacterSheet | undefined {
  for (const id of event.involved) {
    const sheet = sheets[id];
    if (sheet) return sheet;
  }
  return undefined;
}

function trimEnd(s: string): string {
  return s.trim().replace(/[.!?;:,\s]+$/u, "");
}

/** The caller's instruction for this call: what happened (kind + phone-safe summary) and what the caller wants. */
export function buildGoal(event: WorldEvent, caller: CharacterSheet): string {
  return `Tell the player about ${trimEnd(event.summary)} (${event.kind}); you want: ${trimEnd(caller.wants)}.`;
}

/**
 * Picks at most `max` call plans from a game's (already gated) events.
 * Candidates: events with an id, not expired, not used by an existing plan of this game, with a caller that has a sheet.
 * An event whose plan is blocked by a transient rule (outside hours, unverified number, daily limit, silenced) stays a
 * candidate for 24 h from that plan's creation: the SAME plan (same plan_id, status still blocked) is returned to be
 * placed again, never a second plan. Plans blocked by stopped/no_event, or any other status, keep their event used.
 * Score = urgency * freshness; freshness = 1 - 0.5 * (distance from the newest event / event count),
 * since wire events carry no timestamp and arrive newest last. Ties: earlier expiry first.
 */
export function planCalls(snapshot: GameSnapshot, existing: CallPlan[], clock: Clock, max = 1): CallPlan[] {
  if (max <= 0) return [];
  const now = clock.now();
  const nowMs = now.getTime();
  const mine = existing.filter((p) => p.game_id === snapshot.game_id);
  const retries = new Map<string, CallPlan>();
  for (const p of mine) if (isRetryable(p, nowMs) && !retries.has(p.event_id)) retries.set(p.event_id, p);
  const used = new Set(mine.map((p) => p.event_id));
  const count = snapshot.events.length;
  const candidates: Candidate[] = [];
  snapshot.events.forEach((event, index) => {
    if (!event.id) return;
    const retry = retries.get(event.id);
    if (used.has(event.id) && retry === undefined) return;
    const expiresMs = event.expires_at === undefined ? Number.POSITIVE_INFINITY : Date.parse(event.expires_at);
    if (!(expiresMs > nowMs)) return;
    const caller = retry !== undefined ? snapshot.sheets[retry.character_id] : pickCaller(event, snapshot.sheets);
    if (!caller) return;
    const freshness = 1 - 0.5 * ((count - 1 - index) / count);
    const candidate: Candidate = { event, caller, score: event.urgency * freshness, expiresMs };
    if (retry !== undefined) candidate.retry = retry;
    candidates.push(candidate);
  });
  candidates.sort((a, b) => b.score - a.score || (a.expiresMs === b.expiresMs ? 0 : a.expiresMs < b.expiresMs ? -1 : 1));
  return candidates.slice(0, max).map((c) => (c.retry !== undefined ? { ...c.retry } : {
    plan_id: randomUUID(),
    game_id: snapshot.game_id,
    event_id: c.event.id,
    character_id: c.caller.id,
    goal: buildGoal(c.event, c.caller),
    created_at: now.toISOString(),
    status: "planned" as const,
  }));
}
