import type { CharacterSheet, Envelope, Hello, WorldEvent } from "../protocol/types.ts";
import type { CallPlan, OutboundLedger } from "../rules/types.ts";

/** What the bridge remembers about a game while it is closed. Events are stored AFTER the content gate. */
export interface GameSnapshot {
  game_id: string;
  hello: Hello;
  sheets: Record<string, CharacterSheet>;
  events: WorldEvent[];
  updated_at: string;
}

export interface TranscriptLine {
  at: string;
  speaker: "player" | "character" | "system";
  text: string;
}

export interface RingsideStore {
  getSnapshot(gameId: string): GameSnapshot | undefined;
  putSnapshot(snapshot: GameSnapshot): void;
  listGames(): string[];

  enqueueOutbox(gameId: string, envelope: Envelope<"intent" | "call_summary">): void;
  listOutbox(gameId: string): Envelope<"intent" | "call_summary">[];
  ackOutbox(gameId: string, envelopeIds: string[]): void;

  getLedger(playerId: string): OutboundLedger | undefined;
  putLedger(playerId: string, ledger: OutboundLedger): void;

  putPlan(plan: CallPlan): void;
  getPlan(planId: string): CallPlan | undefined;
  listPlans(): CallPlan[];

  appendTranscript(callId: string, line: TranscriptLine): void;
  getTranscript(callId: string): TranscriptLine[];
}
