import type { CallSummary, Intent } from "../protocol/types.ts";

/** What a call needs from the bridge. WP1 implements it over the live socket + outbox. */
export interface GameLink {
  /** Queues to the outbox (until ack) and sends now if the game is connected. Returns the envelope id. */
  deliver(gameId: string, type: "intent", body: Intent): string;
  deliver(gameId: string, type: "call_summary", body: CallSummary): string;
  /** Asks the live game; resolves undefined when the game is offline or does not answer within timeoutMs. */
  ask(gameId: string, characterId: string, callId: string, question: string, timeoutMs?: number): Promise<string | undefined>;
  isConnected(gameId: string): boolean;
}
