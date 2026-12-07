import type { GameLink } from "../bridge/link.ts";
import { closedVerbProblem } from "../bridge/precheck.ts";
import { MAX_SENT_INTENTS } from "../bridge/server.ts";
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
    const outbox = this.#store.listOutbox(gameId);
    let envelope: Envelope<"intent" | "call_summary">;
    if (type === "intent") {
      const intent = body as Intent;
      const snapshot = this.#store.getSnapshot(gameId);
      if (snapshot === undefined) throw new Error(`deliver: game ${gameId} has never sent hello, so it has no verbs`);
      const problem = closedVerbProblem(snapshot.hello, intent.verb, intent.args);
      if (problem !== undefined) throw new Error(`deliver: ${problem}`);
      const queued = outbox.find((e) => e.type === "intent" && (e.body as Intent).intent_id === intent.intent_id);
      if (queued !== undefined) return queued.id;
      envelope = makeEnvelope("intent", intent, this.#clock);
      const sent = { intent_id: intent.intent_id, envelope_id: envelope.id, character_id: intent.character_id, verb: intent.verb, resolved: false };
      this.#store.putSnapshot({ ...snapshot, sent_intents: [...(snapshot.sent_intents ?? []), sent].slice(-MAX_SENT_INTENTS) });
    } else {
      const summary = body as CallSummary;
      const queued = outbox.find((e) => e.type === "call_summary" && (e.body as CallSummary).call_id === summary.call_id);
      if (queued !== undefined) return queued.id;
      envelope = makeEnvelope("call_summary", summary, this.#clock);
    }
    this.#store.enqueueOutbox(gameId, envelope);
    return envelope.id;
  }
}
