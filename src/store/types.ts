import type { CharacterSheet, Envelope, Fact, Hello, MemoryNote, Promise_, WorldEvent } from "../protocol/types.ts";
import type { CallPlan, OutboundLedger } from "../rules/types.ts";

/** An intent the bridge sent, kept after its ack so a late `intent_result` still finds its character and verb. */
export interface SentIntent {
  intent_id: string;
  envelope_id: string;
  character_id: string;
  verb: string;
  resolved: boolean;
}

/** What the bridge remembers about a game while it is closed. Events are stored AFTER the content gate. */
export interface GameSnapshot {
  game_id: string;
  hello: Hello;
  sheets: Record<string, CharacterSheet>;
  events: WorldEvent[];
  updated_at: string;
  sent_intents?: SentIntent[];
  /**
   * Facts from `intent_result`s, per character id, newest last. The bridge process is its ONLY writer:
   * a `character_sheet` replaces `sheets[id]` whole but never touches this, so these facts survive a sheet resend.
   */
  result_facts?: Record<string, Fact[]>;
}

/** Most recent memory notes and promises a recall record keeps per character. */
export const RECALL_CAP = 20;

/**
 * What a character remembers of earlier calls, kept by Ringside itself so the game need not echo it back
 * in `character_sheet`. The call session (the CLI process) is its ONLY writer.
 */
export interface RecallRecord {
  notes: MemoryNote[];
  promises: Promise_[];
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

  getRecall(gameId: string, characterId: string): RecallRecord | undefined;
  putRecall(gameId: string, characterId: string, recall: RecallRecord): void;

  appendTranscript(callId: string, line: TranscriptLine): void;
  getTranscript(callId: string): TranscriptLine[];
}
