import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { type Clock, systemClock } from "../clock.ts";
import { DEFAULT_GATE, gateEvent } from "../gate/gate.ts";
import { makeEnvelope, parseEnvelope } from "../protocol/envelope.ts";
import {
  type CallSummary,
  type Envelope,
  type ErrorCode,
  GAME_TO_BRIDGE,
  type Hello,
  type Intent,
  type IntentResult,
  type MessageType,
  PROTOCOL_VERSION,
  type WorldEvent,
} from "../protocol/types.ts";
import type { GameSnapshot, RingsideStore } from "../store/types.ts";
import type { GameLink } from "./link.ts";
import { closedVerbProblem } from "./precheck.ts";

export const BRIDGE_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7461;
export const DEFAULT_ASK_TIMEOUT_MS = 1500;
export const MAX_EVENTS = 200;
export const MAX_SENT_INTENTS = 200;
const MAX_FRAME_BYTES = 1 << 20;

/** An intent the bridge sent, kept after its ack so a late `intent_result` still finds its character and verb. */
export interface SentIntent {
  intent_id: string;
  envelope_id: string;
  character_id: string;
  verb: string;
  resolved: boolean;
}

/** The stored snapshot plus the bridge's own sent-intent history (an extra key the RingsideStore keeps as is). */
export interface BridgeSnapshot extends GameSnapshot {
  sent_intents?: SentIntent[];
}

export interface BridgeServerOptions {
  store: RingsideStore;
  /** Default 7461; 0 picks a free port (start() reports it). */
  port?: number;
  /** When set and non-empty, `hello.token` must equal it. */
  token?: string;
  clock?: Clock;
  /** Content gate; default `gateEvent` with DEFAULT_GATE. A gate that throws drops the event. */
  gate?: (event: WorldEvent) => WorldEvent | undefined;
  /** Log sink; default stderr. */
  log?: (line: string) => void;
}

type EventListener = (event: WorldEvent, gameId: string) => void;

interface PendingAsk {
  gameId: string;
  resolve: (answer: string | undefined) => void;
  timer: NodeJS.Timeout;
}

/** The loopback WebSocket server a game connects to (docs/protocol.md), and the GameLink calls use. */
export class BridgeServer implements GameLink {
  readonly #store: RingsideStore;
  readonly #port: number;
  readonly #token: string | undefined;
  readonly #clock: Clock;
  readonly #gate: (event: WorldEvent) => WorldEvent | undefined;
  readonly #log: (line: string) => void;
  readonly #games = new Map<string, WebSocket>();
  readonly #bound = new Map<WebSocket, string>();
  readonly #asks = new Map<string, PendingAsk>();
  readonly #listeners = new Set<EventListener>();
  #http: Server | undefined;
  #wss: WebSocketServer | undefined;

  constructor(options: BridgeServerOptions) {
    this.#store = options.store;
    this.#port = options.port ?? DEFAULT_PORT;
    this.#token = options.token === "" ? undefined : options.token;
    this.#clock = options.clock ?? systemClock;
    this.#gate = options.gate ?? ((e) => gateEvent(e, DEFAULT_GATE));
    this.#log = options.log ?? ((line) => process.stderr.write(`[ringside bridge] ${line}\n`));
  }

  async start(): Promise<{ port: number }> {
    if (this.#http !== undefined) throw new Error("BridgeServer: already started");
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
    const http = createServer((_req, res) => res.writeHead(426, { "content-type": "text/plain" }).end("WebSocket only\n"));
    http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      // Browsers always send Origin, game clients do not: a web page must not drive the bridge.
      if (req.headers.origin !== undefined) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.#accept(ws));
    });
    this.#wss = wss;
    this.#http = http;
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(this.#port, BRIDGE_HOST, () => {
        http.off("error", reject);
        resolve();
      });
    });
    return { port: (http.address() as AddressInfo).port };
  }

  async stop(): Promise<void> {
    for (const ask of this.#asks.values()) {
      clearTimeout(ask.timer);
      ask.resolve(undefined);
    }
    this.#asks.clear();
    this.#wss?.clients.forEach((ws) => ws.terminate());
    const http = this.#http;
    this.#wss?.close();
    this.#http = undefined;
    this.#wss = undefined;
    if (http !== undefined) await new Promise<void>((resolve) => http.close(() => resolve()));
  }

  /** Subscribes to every newly stored (gated) world event. Returns the unsubscribe function. */
  onEvent(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  isConnected(gameId: string): boolean {
    return this.#games.get(gameId)?.readyState === WebSocket.OPEN;
  }

  deliver(gameId: string, type: "intent", body: Intent): string;
  deliver(gameId: string, type: "call_summary", body: CallSummary): string;
  deliver(gameId: string, type: "intent" | "call_summary", body: Intent | CallSummary): string {
    const outbox = this.#store.listOutbox(gameId);
    let envelope: Envelope<"intent" | "call_summary">;
    if (type === "intent") {
      const intent = body as Intent;
      const snapshot = this.#snapshot(gameId);
      if (snapshot === undefined) throw new Error(`deliver: game ${gameId} has never sent hello, so it has no verbs`);
      const problem = closedVerbProblem(snapshot.hello, intent.verb, intent.args);
      if (problem !== undefined) throw new Error(`deliver: ${problem}`);
      const queued = outbox.find((e) => e.type === "intent" && (e.body as Intent).intent_id === intent.intent_id);
      if (queued !== undefined) return queued.id;
      const sent = snapshot.sent_intents?.find((s) => s.intent_id === intent.intent_id);
      if (sent !== undefined) return sent.envelope_id;
      envelope = makeEnvelope("intent", intent, this.#clock);
      const history = [...(snapshot.sent_intents ?? []), sentIntent(intent, envelope.id)].slice(-MAX_SENT_INTENTS);
      const next: BridgeSnapshot = { ...snapshot, sent_intents: history };
      this.#store.putSnapshot(next);
    } else {
      const summary = body as CallSummary;
      const queued = outbox.find((e) => e.type === "call_summary" && (e.body as CallSummary).call_id === summary.call_id);
      if (queued !== undefined) return queued.id;
      envelope = makeEnvelope("call_summary", summary, this.#clock);
    }
    this.#store.enqueueOutbox(gameId, envelope);
    const ws = this.#games.get(gameId);
    if (ws !== undefined) this.#send(ws, envelope);
    return envelope.id;
  }

  ask(gameId: string, characterId: string, callId: string, question: string, timeoutMs = DEFAULT_ASK_TIMEOUT_MS): Promise<string | undefined> {
    const ws = this.#games.get(gameId);
    if (ws === undefined || !this.isConnected(gameId)) return Promise.resolve(undefined);
    const queryId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#asks.delete(queryId);
        resolve(undefined);
      }, timeoutMs);
      this.#asks.set(queryId, { gameId, resolve, timer });
      this.#send(ws, makeEnvelope("query", { query_id: queryId, call_id: callId, character_id: characterId, question }, this.#clock));
    });
  }

  // ---- connection handling ----

  #accept(ws: WebSocket): void {
    ws.on("message", (data, isBinary) => {
      try {
        this.#onFrame(ws, isBinary ? undefined : data.toString());
      } catch (err) {
        this.#log(`frame handling failed: ${(err as Error).message}`);
      }
    });
    ws.on("error", (err) => this.#log(`socket error: ${err.message}`));
    ws.on("close", () => this.#unbind(ws));
  }

  #onFrame(ws: WebSocket, raw: string | undefined): void {
    if (raw === undefined) return this.#error(ws, "bad_message", "binary frames are not part of the protocol");
    const parsed = parseEnvelope(raw);
    if (!parsed.ok) return this.#error(ws, "bad_message", parsed.error);
    const env = parsed.envelope;
    if (!(GAME_TO_BRIDGE as readonly MessageType[]).includes(env.type)) {
      return this.#error(ws, "bad_message", `"${env.type}" is not a game -> bridge message`);
    }
    if (env.type === "hello") return this.#onHello(ws, env.body as Hello);
    const gameId = this.#bound.get(ws);
    if (gameId === undefined) return this.#error(ws, "not_hello", "the first frame must be hello", true);
    switch (env.type) {
      case "character_sheet": {
        const sheet = (env as Envelope<"character_sheet">).body;
        return this.#update(gameId, (s) => void (s.sheets[sheet.id] = sheet));
      }
      case "world_event":
        return this.#onWorldEvent(gameId, (env as Envelope<"world_event">).body);
      case "intent_result":
        return this.#onIntentResult(gameId, (env as Envelope<"intent_result">).body);
      case "query_result": {
        const { query_id, answer } = (env as Envelope<"query_result">).body;
        const ask = this.#asks.get(query_id);
        if (ask === undefined || ask.gameId !== gameId) return this.#log(`query_result for unknown query ${query_id}`);
        clearTimeout(ask.timer);
        this.#asks.delete(query_id);
        return ask.resolve(answer);
      }
      case "ack":
        return this.#store.ackOutbox(gameId, (env as Envelope<"ack">).body.ids);
    }
  }

  #onHello(ws: WebSocket, hello: Hello): void {
    if (this.#token !== undefined && !sameToken(hello.token, this.#token)) return this.#error(ws, "bad_token", "token mismatch", true);
    if (hello.protocol !== PROTOCOL_VERSION) {
      return this.#error(ws, "bad_protocol", `this bridge speaks protocol ${PROTOCOL_VERSION}, not ${hello.protocol}`, true);
    }
    const gameId = hello.game_id;
    this.#unbind(ws);
    const previous = this.#games.get(gameId);
    if (previous !== undefined && previous !== ws) {
      this.#bound.delete(previous);
      previous.close(4000, "replaced by a newer connection");
    }
    this.#games.set(gameId, ws);
    this.#bound.set(ws, gameId);

    const { token: _secret, ...stored } = hello; // the token is a secret: never persisted
    const existing = this.#snapshot(gameId);
    const base: BridgeSnapshot = existing ?? { game_id: gameId, hello: stored, sheets: {}, events: [], updated_at: "" };
    this.#store.putSnapshot({ ...base, hello: stored, updated_at: this.#clock.now().toISOString() });

    const outbox = this.#store.listOutbox(gameId);
    this.#send(ws, makeEnvelope("welcome", { protocol: PROTOCOL_VERSION, pending: outbox.length }, this.#clock));
    for (const envelope of outbox) this.#send(ws, envelope);
  }

  #onWorldEvent(gameId: string, event: WorldEvent): void {
    let gated: WorldEvent | undefined;
    try {
      gated = this.#gate(event);
    } catch (err) {
      this.#log(`gate failed on event ${event.id}, dropped: ${(err as Error).message}`);
      return;
    }
    if (gated === undefined) return;
    const kept = gated;
    let isNew = false;
    this.#update(gameId, (s) => {
      const others = s.events.filter((e) => e.id !== kept.id);
      isNew = others.length === s.events.length;
      s.events = [...others, kept].slice(-MAX_EVENTS);
    });
    if (!isNew) return;
    for (const listener of this.#listeners) {
      try {
        listener(kept, gameId);
      } catch (err) {
        this.#log(`event listener failed: ${(err as Error).message}`);
      }
    }
  }

  #onIntentResult(gameId: string, result: IntentResult): void {
    this.#update(gameId, (s) => {
      const sent = s.sent_intents?.find((i) => i.intent_id === result.intent_id);
      if (sent === undefined) return this.#log(`intent_result for unknown intent ${result.intent_id}`);
      if (sent.resolved) return this.#log(`duplicate intent_result for ${result.intent_id} ignored`);
      sent.resolved = true;
      const sheet = s.sheets[sent.character_id];
      if (sheet === undefined) return this.#log(`intent_result for ${result.intent_id}: no sheet for ${sent.character_id}`);
      const verdict = result.accepted ? "accepted" : "rejected";
      sheet.facts.push(...result.new_facts, { text: `Result of ${sent.verb}: ${verdict} - ${result.reason}`, source: "intent_result" });
    });
  }

  #unbind(ws: WebSocket): void {
    const gameId = this.#bound.get(ws);
    if (gameId === undefined) return;
    this.#bound.delete(ws);
    if (this.#games.get(gameId) !== ws) return;
    this.#games.delete(gameId);
    for (const [id, ask] of this.#asks) {
      if (ask.gameId !== gameId) continue;
      clearTimeout(ask.timer);
      this.#asks.delete(id);
      ask.resolve(undefined); // offline: the caller answers from the snapshot
    }
  }

  // ---- helpers ----

  #snapshot(gameId: string): BridgeSnapshot | undefined {
    return this.#store.getSnapshot(gameId) as BridgeSnapshot | undefined;
  }

  /** Read, change, write back. Only ever called for a bound game, whose hello created the snapshot. */
  #update(gameId: string, change: (s: BridgeSnapshot) => void): void {
    const snapshot = this.#snapshot(gameId);
    if (snapshot === undefined) return this.#log(`no snapshot for ${gameId}`);
    change(snapshot);
    snapshot.updated_at = this.#clock.now().toISOString();
    this.#store.putSnapshot(snapshot);
  }

  #send(ws: WebSocket, envelope: Envelope): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(envelope));
  }

  #error(ws: WebSocket, code: ErrorCode, message: string, close = false): void {
    this.#send(ws, makeEnvelope("error", { code, message }, this.#clock));
    if (close) ws.close(1008, code);
  }
}

function sentIntent(intent: Intent, envelopeId: string): SentIntent {
  return { intent_id: intent.intent_id, envelope_id: envelopeId, character_id: intent.character_id, verb: intent.verb, resolved: false };
}

function sameToken(given: string | undefined, wanted: string): boolean {
  if (given === undefined) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(given), digest(wanted));
}
