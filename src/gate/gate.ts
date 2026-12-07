import type { WorldEvent } from "../protocol/types.ts";

export interface GateConfig {
  /** Events at or below this rating pass unchanged. Default 1. */
  max_rating: number;
  /** Events at or below this rating (and above max_rating) are reduced to their oblique text. Default 2. */
  oblique_rating: number;
}

export const DEFAULT_GATE: GateConfig = { max_rating: 1, oblique_rating: 2 };
export const OBLIQUE_FALLBACK = "that business we talked about";

/**
 * Returns the phone-safe event, or undefined when it must not reach any model.
 * Always returns a copy; the input is never mutated.
 * - rating <= max_rating: passes unchanged.
 * - rating <= oblique_rating: reduced; summary becomes `oblique` (or OBLIQUE_FALLBACK) and the `oblique` key is removed.
 * - anything higher (or a non-numeric rating): dropped.
 */
export function gateEvent(event: WorldEvent, cfg: GateConfig = DEFAULT_GATE): WorldEvent | undefined {
  if (event.rating <= cfg.max_rating) return structuredClone(event);
  if (event.rating <= cfg.oblique_rating) {
    const { oblique, ...rest } = structuredClone(event);
    return { ...rest, summary: oblique ?? OBLIQUE_FALLBACK };
  }
  return undefined;
}
