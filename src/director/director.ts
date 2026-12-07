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
 * Score = urgency * freshness; freshness = 1 - 0.5 * (distance from the newest event / event count),
 * since wire events carry no timestamp and arrive newest last. Ties: earlier expiry first.
 */
export function planCalls(snapshot: GameSnapshot, existing: CallPlan[], clock: Clock, max = 1): CallPlan[] {
  if (max <= 0) return [];
  const now = clock.now();
  const nowMs = now.getTime();
  const used = new Set(existing.filter((p) => p.game_id === snapshot.game_id).map((p) => p.event_id));
  const count = snapshot.events.length;
  const candidates: Candidate[] = [];
  snapshot.events.forEach((event, index) => {
    if (!event.id || used.has(event.id)) return;
    const expiresMs = event.expires_at === undefined ? Number.POSITIVE_INFINITY : Date.parse(event.expires_at);
    if (!(expiresMs > nowMs)) return;
    const caller = pickCaller(event, snapshot.sheets);
    if (!caller) return;
    const freshness = 1 - 0.5 * ((count - 1 - index) / count);
    candidates.push({ event, caller, score: event.urgency * freshness, expiresMs });
  });
  candidates.sort((a, b) => b.score - a.score || (a.expiresMs === b.expiresMs ? 0 : a.expiresMs < b.expiresMs ? -1 : 1));
  return candidates.slice(0, max).map((c) => ({
    plan_id: randomUUID(),
    game_id: snapshot.game_id,
    event_id: c.event.id,
    character_id: c.caller.id,
    goal: buildGoal(c.event, c.caller),
    created_at: now.toISOString(),
    status: "planned",
  }));
}
