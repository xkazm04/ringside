// Ringside wire protocol v1. Every identifier here is part of the contract in docs/protocol.md.
// Absent-value convention: optional keys are OMITTED, never null. Arrays may be empty.

export const PROTOCOL_VERSION = 1;

export type ArgType = "int" | "string";
export type ArgValue = number | string;

export interface Envelope<T extends MessageType = MessageType> {
  v: typeof PROTOCOL_VERSION;
  type: T;
  id: string; // uuid, unique per envelope; receivers dedupe on it
  sent_at: string; // ISO-8601 UTC
  body: BodyOf<T>;
}

// ---- game -> bridge ----

export interface VerbDecl {
  verb: string;
  args: Record<string, ArgType>;
}

export interface Hello {
  game_id: string;
  token?: string;
  protocol: typeof PROTOCOL_VERSION;
  verbs: VerbDecl[];
  /** Numbers the bridge pre-checks intents against while the game is closed: `max_<verb>_<arg>`. */
  limits: Record<string, number>;
  now_game?: string;
}

export interface Fact {
  text: string;
  source: string;
}

export interface MemoryNote {
  at: string; // ISO-8601 UTC
  note: string;
}

export type PromiseBy = "player" | "character";

export interface Promise_ {
  at: string;
  by: PromiseBy;
  text: string;
}

export interface CharacterSheet {
  id: string;
  name: string;
  voice: string;
  language: string; // "en" in v1
  persona: string;
  wants: string;
  lies_about?: string;
  facts: Fact[];
  memory: MemoryNote[];
  promises: Promise_[];
}

export type Rating = 0 | 1 | 2 | 3;

export interface WorldEvent {
  id: string;
  kind: string;
  involved: string[]; // character ids
  summary: string; // phone-safe
  oblique?: string; // used instead of summary when the gate reduces the event
  rating: Rating;
  urgency: number; // 1..5
  expires_at?: string; // ISO-8601 UTC
}

export interface IntentResult {
  intent_id: string;
  accepted: boolean;
  reason: string;
  new_facts: Fact[];
}

export interface QueryResult {
  query_id: string;
  answer: string;
}

export interface Ack {
  ids: string[]; // envelope ids
}

// ---- bridge -> game ----

export type Precheck = "pass" | "fail";

export interface Intent {
  intent_id: string;
  call_id: string;
  character_id: string;
  verb: string;
  args: Record<string, ArgValue>;
  excerpt: string;
  precheck: Precheck;
}

export type CallDirection = "inbound" | "outbound";
export type CallOutcome = "completed" | "missed" | "hung_up";

export interface CallSummary {
  call_id: string;
  character_id: string;
  direction: CallDirection;
  outcome: CallOutcome;
  summary: string;
  memory_notes: string[];
  promises: { by: PromiseBy; text: string }[];
  intent_ids: string[];
}

export interface Query {
  query_id: string;
  call_id: string;
  character_id: string;
  question: string;
}

export interface Welcome {
  protocol: typeof PROTOCOL_VERSION;
  pending: number; // outbox envelopes about to be resent
}

export type ErrorCode = "bad_token" | "bad_protocol" | "bad_message" | "not_hello";

export interface ErrorBody {
  code: ErrorCode;
  message: string;
}

export interface Bodies {
  hello: Hello;
  character_sheet: CharacterSheet;
  world_event: WorldEvent;
  intent_result: IntentResult;
  query_result: QueryResult;
  ack: Ack;
  intent: Intent;
  call_summary: CallSummary;
  query: Query;
  welcome: Welcome;
  error: ErrorBody;
}

export type MessageType = keyof Bodies;
export type BodyOf<T extends MessageType> = Bodies[T];

export const GAME_TO_BRIDGE = ["hello", "character_sheet", "world_event", "intent_result", "query_result", "ack"] as const;
export const BRIDGE_TO_GAME = ["intent", "call_summary", "query", "welcome", "error"] as const;

/** Envelopes the bridge keeps in its outbox until the game acks them. */
export const OUTBOX_TYPES = ["intent", "call_summary"] as const;
