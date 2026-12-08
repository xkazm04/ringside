import type { Envelope } from "../protocol/types.ts";
import type { CallPlan, OutboundLedger } from "../rules/types.ts";
import type { GameSnapshot, RecallRecord, RingsideStore, TranscriptLine } from "./types.ts";

/** In-memory store for tests. The file-backed store (WP1) implements the same interface. */
export class MemoryStore implements RingsideStore {
  snapshots = new Map<string, GameSnapshot>();
  outbox = new Map<string, Envelope<"intent" | "call_summary">[]>();
  ledgers = new Map<string, OutboundLedger>();
  plans = new Map<string, CallPlan>();
  transcripts = new Map<string, TranscriptLine[]>();
  recalls = new Map<string, RecallRecord>();

  getSnapshot(gameId: string) { return structuredClone(this.snapshots.get(gameId)); }
  putSnapshot(s: GameSnapshot) { this.snapshots.set(s.game_id, structuredClone(s)); }
  listGames() { return [...this.snapshots.keys()]; }

  enqueueOutbox(gameId: string, e: Envelope<"intent" | "call_summary">) {
    const list = this.outbox.get(gameId) ?? [];
    if (!list.some((x) => x.id === e.id)) list.push(structuredClone(e));
    this.outbox.set(gameId, list);
  }
  listOutbox(gameId: string) { return structuredClone(this.outbox.get(gameId) ?? []); }
  ackOutbox(gameId: string, ids: string[]) {
    const drop = new Set(ids);
    this.outbox.set(gameId, (this.outbox.get(gameId) ?? []).filter((e) => !drop.has(e.id)));
  }

  getLedger(playerId: string) { return structuredClone(this.ledgers.get(playerId)); }
  putLedger(playerId: string, l: OutboundLedger) { this.ledgers.set(playerId, structuredClone(l)); }

  putPlan(p: CallPlan) { this.plans.set(p.plan_id, structuredClone(p)); }
  getPlan(id: string) { return structuredClone(this.plans.get(id)); }
  listPlans() { return [...this.plans.values()].map((p) => structuredClone(p)); }

  getRecall(gameId: string, characterId: string) { return structuredClone(this.recalls.get(JSON.stringify([gameId, characterId]))); }
  putRecall(gameId: string, characterId: string, r: RecallRecord) { this.recalls.set(JSON.stringify([gameId, characterId]), structuredClone(r)); }

  appendTranscript(callId: string, line: TranscriptLine) {
    const t = this.transcripts.get(callId) ?? [];
    t.push({ ...line });
    this.transcripts.set(callId, t);
  }
  getTranscript(callId: string) { return [...(this.transcripts.get(callId) ?? [])]; }
}
