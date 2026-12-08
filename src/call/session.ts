import { randomUUID } from "node:crypto";
import type { GameLink } from "../bridge/link.ts";
import type { Clock } from "../clock.ts";
import type { Performer, ToolResult, ToolSpec, Turn } from "../performer/types.ts";
import type { CallDirection, CallOutcome, CallSummary, CharacterSheet, Hello, Intent, WorldEvent } from "../protocol/types.ts";
import { onInbound, recordPlaced } from "../rules/outbound.ts";
import { type CallPlan, defaultLedger } from "../rules/types.ts";
import { RECALL_CAP, type RingsideStore, type TranscriptLine } from "../store/types.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { type SummaryParts, type Summarizer, performerSummarizer } from "./summary.ts";
import { callTools, runTool } from "./tools.ts";

/** Model rounds per player line; past it, further tool calls get an error result and the turn ends. */
export const MAX_TOOL_ROUNDS = 4;
export const DEFAULT_PLAYER = "default";

export interface CallSessionOptions {
  store: RingsideStore;
  link: GameLink;
  performer: Performer;
  clock: Clock;
  gameId: string;
  characterId: string;
  direction: CallDirection;
  /** The outbound plan this call answers; required for outbound calls placed by the director. */
  plan?: CallPlan;
  playerId?: string;
  /** Receives the character's speech as it streams (model text and pause fillers). */
  onText?: (chunk: string) => void;
  /** Default: one extra performer call that returns JSON, with a deterministic fallback. */
  summarize?: Summarizer;
  lookupTimeoutMs?: number;
}

/** One text phone call between the player and a character. */
export class CallSession {
  readonly callId: string = randomUUID();
  readonly direction: CallDirection;
  readonly sheet: CharacterSheet;
  readonly intents: Intent[] = [];
  readonly history: Turn[] = [];
  readonly #o: CallSessionOptions;
  readonly #hello: Hello;
  readonly #system: string;
  readonly #tools: ToolSpec[];
  readonly #playerId: string;
  #lastPlayerLine = "";
  #opened = false;
  #ended = false;

  constructor(options: CallSessionOptions) {
    this.#o = options;
    this.direction = options.direction;
    this.#playerId = options.playerId ?? DEFAULT_PLAYER;
    const snapshot = options.store.getSnapshot(options.gameId);
    if (snapshot === undefined) throw new Error(`no snapshot for game ${options.gameId}: start the game once with the bridge running`);
    const sheet = snapshot.sheets[options.characterId];
    if (sheet === undefined) throw new Error(`game ${options.gameId} has no character "${options.characterId}"`);
    if (options.plan !== undefined && (options.plan.character_id !== sheet.id || options.plan.game_id !== options.gameId)) {
      throw new Error(`plan ${options.plan.plan_id} is for ${options.plan.game_id}/${options.plan.character_id}`);
    }
    this.sheet = sheet;
    this.#hello = snapshot.hello;
    const events: WorldEvent[] = snapshot.events;
    const recall = options.store.getRecall(options.gameId, sheet.id);
    this.#system = buildSystemPrompt({ sheet, hello: snapshot.hello, events, direction: options.direction, now: options.clock.now(), ...(snapshot.result_facts?.[sheet.id] ? { resultFacts: snapshot.result_facts[sheet.id] } : {}), ...(recall ? { recall } : {}), ...(options.plan ? { plan: options.plan } : {}) });
    this.#tools = callTools(snapshot.hello);
  }

  get systemPrompt(): string {
    return this.#system;
  }

  get tools(): ToolSpec[] {
    return this.#tools;
  }

  /** The line connects: updates plan + ledger, then the character speaks first. Returns the opening line. */
  async open(): Promise<string> {
    if (this.#opened) throw new Error("call already open");
    this.#opened = true;
    const { store, clock, plan } = this.#o;
    const ledger = store.getLedger(this.#playerId) ?? defaultLedger(this.#playerId);
    if (plan !== undefined) {
      const answered: CallPlan = { ...plan, status: "answered" };
      store.putPlan(answered);
      store.putLedger(this.#playerId, recordPlaced(ledger, answered, true, clock));
    } else if (this.direction === "inbound") {
      store.putLedger(this.#playerId, onInbound(ledger));
    }
    const cue = this.direction === "inbound" ? "(The phone rings. The player is calling you. Pick up.)" : "(The player picks up your call.)";
    this.#line("system", cue);
    return this.#exchange(cue);
  }

  /** The player says one line; the character answers (after any tool calls). Returns everything the character said. */
  async say(line: string): Promise<string> {
    if (!this.#opened || this.#ended) throw new Error("call is not open");
    this.#lastPlayerLine = line;
    this.#line("player", line);
    return this.#exchange(line);
  }

  /** Ends the call: summarises it and delivers `call_summary` with every intent made on it. */
  async hangUp(outcome: Exclude<CallOutcome, "missed">): Promise<CallSummary> {
    if (this.#ended) throw new Error("call already ended");
    this.#ended = true;
    this.#line("system", `call ended: ${outcome}`);
    const summarize = this.#o.summarize ?? performerSummarizer(this.#o.performer);
    const parts: SummaryParts = await summarize({ sheet: this.sheet, transcript: this.#o.store.getTranscript(this.callId), intents: this.intents });
    const summary: CallSummary = {
      call_id: this.callId,
      character_id: this.sheet.id,
      direction: this.direction,
      outcome,
      summary: parts.summary,
      memory_notes: parts.memory_notes,
      promises: parts.promises,
      intent_ids: this.intents.map((i) => i.intent_id),
    };
    this.#remember(parts);
    this.#o.link.deliver(this.#o.gameId, "call_summary", summary);
    return summary;
  }

  /** Keeps this call's notes and promises (newest last, capped) so the next call opens knowing them. */
  #remember(parts: SummaryParts): void {
    if (parts.memory_notes.length === 0 && parts.promises.length === 0) return;
    const { store, gameId, clock } = this.#o;
    const at = clock.now().toISOString();
    const before = store.getRecall(gameId, this.sheet.id) ?? { notes: [], promises: [] };
    store.putRecall(gameId, this.sheet.id, {
      notes: [...before.notes, ...parts.memory_notes.map((note) => ({ at, note }))].slice(-RECALL_CAP),
      promises: [...before.promises, ...parts.promises.map((p) => ({ at, by: p.by, text: p.text }))].slice(-RECALL_CAP),
    });
  }

  async #exchange(userText: string): Promise<string> {
    this.history.push({ role: "user", text: userText });
    const spoken: string[] = [];
    let last = " ";
    // Streams to the listener with one space between separate utterances (model rounds, fillers).
    const emit = (chunk: string, utterance: boolean) => {
      if (chunk === "") return;
      if (utterance && !/\s/.test(last)) this.#o.onText?.(" ");
      this.#o.onText?.(chunk);
      last = chunk.slice(-1);
    };
    const speak = (text: string) => {
      if (text === "") return;
      spoken.push(text);
      this.#line("character", text);
    };
    for (let round = 1; ; round++) {
      let first = true;
      const onChunk = (c: string) => {
        emit(c, first);
        first = false;
      };
      const out = await this.#o.performer.turn({ system: this.#system, history: this.history, tools: this.#tools }, onChunk);
      this.history.push({
        role: "assistant",
        text: out.text,
        ...(out.toolCalls.length > 0 ? { toolCalls: out.toolCalls } : {}),
        ...(out.replay !== undefined && out.replay.length > 0 ? { replay: out.replay } : {}),
      });
      speak(out.text.trim());
      if (out.toolCalls.length === 0) break;
      const results: ToolResult[] = [];
      for (const call of out.toolCalls) {
        if (round > MAX_TOOL_ROUNDS) {
          results.push({ id: call.id, content: "too many tool calls on one line; answer the player now", is_error: true });
          continue;
        }
        const filler = (line: string) => {
          emit(line, true);
          speak(line);
        };
        const ctx = { link: this.#o.link, hello: this.#hello, sheet: this.sheet, callId: this.callId, lastPlayerLine: this.#lastPlayerLine, speak: filler };
        const outcome = await runTool(this.#o.lookupTimeoutMs !== undefined ? { ...ctx, lookupTimeoutMs: this.#o.lookupTimeoutMs } : ctx, call.id, call.name, call.input);
        results.push(outcome.result);
        if (outcome.intent !== undefined) this.intents.push(outcome.intent.intent);
        if (outcome.system !== undefined) this.#line("system", outcome.system);
        else if (outcome.result.is_error === true) this.#line("system", `tool ${call.name} error: ${outcome.result.content}`);
      }
      this.history.push({ role: "tool_results", results });
      if (round > MAX_TOOL_ROUNDS) break;
    }
    return spoken.join(" ");
  }

  #line(speaker: TranscriptLine["speaker"], text: string): void {
    this.#o.store.appendTranscript(this.callId, { at: this.#o.clock.now().toISOString(), speaker, text });
  }
}
