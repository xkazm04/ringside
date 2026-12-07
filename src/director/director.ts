import type { Clock } from "../clock.ts";
import type { CallPlan } from "../rules/types.ts";
import type { GameSnapshot } from "../store/types.ts";

/** Picks at most `max` call plans from a game's (already gated) events. Implemented by WP2. */
export function planCalls(_snapshot: GameSnapshot, _existing: CallPlan[], _clock: Clock, _max = 1): CallPlan[] {
  throw new Error("planCalls: not implemented (WP2)");
}
