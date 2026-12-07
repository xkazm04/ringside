import type { WorldEvent } from "../protocol/types.ts";

export interface GateConfig {
  /** Events at or below this rating pass unchanged. Default 1. */
  max_rating: number;
  /** Events at or below this rating (and above max_rating) are reduced to their oblique text. Default 2. */
  oblique_rating: number;
}

export const DEFAULT_GATE: GateConfig = { max_rating: 1, oblique_rating: 2 };
export const OBLIQUE_FALLBACK = "that business we talked about";

/** Returns the phone-safe event, or undefined when it must not reach any model. Implemented by WP2. */
export function gateEvent(_event: WorldEvent, _cfg: GateConfig = DEFAULT_GATE): WorldEvent | undefined {
  throw new Error("gateEvent: not implemented (WP2)");
}
