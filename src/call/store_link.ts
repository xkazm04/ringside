import { type GameLink, MAX_SENT_INTENTS } from "../bridge/link.ts";
import { closedVerbProblem } from "../bridge/precheck.ts";
import { type Clock, systemClock } from "../clock.ts";
import { makeEnvelope } from "../protocol/envelope.ts";
import type { CallSummary, Envelope, Intent } from "../protocol/types.ts";
import type { RingsideStore } from "../store/types.ts";

/**
 * The offline GameLink the CLI uses: it writes straight into the store's outbox (the bridge resends the
 * outbox at the game's next hello) and records each intent in `sent_intents`, as BridgeServer does, so a
 * later `intent_result` still finds its character. It never reaches a live game: ask() is always undefined.
 */
export class StoreLink implements GameLink {
  readonly #store: RingsideStore;
  readonly #clock: Clock;

  constructor(store: RingsideStore, clock: Clock = systemClock) {
    this.#store = store;
    this.#clock = clock;
  }

  isConnected(_gameId: string): boolean {
    return false;
  }

  async ask(_gameId: string, _characterId: string, _callId: string, _question: string, _timeoutMs?: number): Promise<string | undefined> {
    return undefined;
  }

  deliver(gameId: string, type: "intent", body: Intent): string;
  deliver(gameId: string, type: "call_summary", body: CallSummary): string;
  deliver(gameId: string, type: "intent" | "call_summary", body: Intent | CallSummary): string {
    return this.deliverEnvelope(gameId, makeEnvelope(type, body as never, this.#clock) as Envelope<"intent" | "call_summary">);
  }

  /**
   * Queues an envelope someone else already minted (ControlLink's fallback): the same closed-verb check,
   * outbox dedupe and sent_intents bookkeeping as BridgeServer. Idempotent by envelope id.
   */
  deliverEnvelope(gameId: string, envelope: Envelope<"intent" | "call_summary">): string {
    const outbox = this.#store.listOutbox(gameId);
    const same = outbox.find((e) => e.id === envelope.id);
    if (same !== undefined) return same.id;
    if (envelope.type === "intent") {
      const intent = envelope.body as Intent;
      const snapshot = this.#store.getSnapshot(gameId);
      if (snapshot === undefined) throw new Error(`deliver: game ${gameId} has never sent hello, so it has no verbs`);
      const problem = closedVerbProblem(snapshot.hello, intent.verb, intent.args);
      if (problem !== undefined) throw new Error(`deliver: ${problem}`);
      const queued = outbox.find((e) => e.type === "intent" && (e.body as Intent).intent_id === intent.intent_id);
      if (queued !== undefined) return queued.id;
      const sent = snapshot.sent_intents?.find((s) => s.intent_id === intent.intent_id);
      if (sent !== undefined) return sent.envelope_id;
      const entry = { intent_id: intent.intent_id, envelope_id: envelope.id, character_id: intent.character_id, verb: intent.verb, resolved: false };
      this.#store.putSnapshot({ ...snapshot, sent_intents: [...(snapshot.sent_intents ?? []), entry].slice(-MAX_SENT_INTENTS) });
    } else {
      const summary = envelope.body as CallSummary;
      const queued = outbox.find((e) => e.type === "call_summary" && (e.body as CallSummary).call_id === summary.call_id);
      if (queued !== undefined) return queued.id;
    }
    this.#store.enqueueOutbox(gameId, envelope);
    return envelope.id;
  }
}
