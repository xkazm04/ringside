import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import { StoreLink } from "../call/store_link.ts";
import { type Clock, systemClock } from "../clock.ts";
import { makeEnvelope, parseEnvelope } from "../protocol/envelope.ts";
import type { CallSummary, Envelope, Intent } from "../protocol/types.ts";
import { FileStore } from "../store/file_store.ts";
import type { GameLink } from "./link.ts";

// ---- the control channel's wire (internal JSON between the CLI and `serve`; NOT protocol v1) ----

export type ControlIn =
  | { op: "watch"; game_id: string }
  | { op: "deliver"; game_id: string; envelope: Envelope<"intent" | "call_summary"> }
  | { op: "ask"; req_id: string; game_id: string; character_id: string; call_id: string; question: string; timeout_ms: number };

export type ControlOut =
  | { op: "status"; game_id: string; connected: boolean }
  | { op: "delivered"; envelope_id: string }
  | { op: "refused"; envelope_id: string; reason: string }
  | { op: "answer"; req_id: string; answer?: string };

const isStr = (v: unknown): v is string => typeof v === "string" && v !== "";
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validates a client -> bridge control frame. */
export function parseControlFrame(raw: string | undefined): { ok: true; frame: ControlIn } | { ok: false; error: string } {
  if (raw === undefined) return { ok: false, error: "binary frame" };
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return { ok: false, error: "not JSON" };
  }
  if (!isObj(v) || !isStr(v.game_id)) return { ok: false, error: "needs a game_id" };
  const game_id = v.game_id;
  switch (v.op) {
    case "watch":
      return { ok: true, frame: { op: "watch", game_id } };
    case "deliver": {
      const parsed = parseEnvelope(JSON.stringify(v.envelope));
      if (!parsed.ok) return { ok: false, error: `deliver: ${parsed.error}` };
      if (parsed.envelope.type !== "intent" && parsed.envelope.type !== "call_summary") return { ok: false, error: "deliver: only intent or call_summary" };
      return { ok: true, frame: { op: "deliver", game_id, envelope: parsed.envelope as Envelope<"intent" | "call_summary"> } };
    }
    case "ask":
      if (!isStr(v.req_id) || !isStr(v.character_id) || !isStr(v.call_id) || typeof v.question !== "string") return { ok: false, error: "ask: missing field" };
      if (typeof v.timeout_ms !== "number" || !(v.timeout_ms > 0) || v.timeout_ms > 60_000) return { ok: false, error: "ask: bad timeout_ms" };
      return { ok: true, frame: { op: "ask", req_id: v.req_id, game_id, character_id: v.character_id, call_id: v.call_id, question: v.question, timeout_ms: v.timeout_ms } };
    default:
      return { ok: false, error: `unknown op ${String(v.op)}` };
  }
}

export function sameToken(given: string | undefined, wanted: string): boolean {
  if (given === undefined) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(given), digest(wanted));
}

// ---- discovery: <RINGSIDE_HOME>/bridge.json ----

export interface BridgeInfo {
  pid: number;
  port: number;
  token: string;
}

const infoPath = (root: string) => join(root, "bridge.json");

export function writeBridgeInfo(root: string, info: BridgeInfo): void {
  const tmp = `${infoPath(root)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  renameSync(tmp, infoPath(root));
}

/** The file's content, or undefined when it is absent or malformed. */
export function readBridgeInfo(root: string): BridgeInfo | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(infoPath(root), "utf8"));
    if (isObj(v) && Number.isInteger(v.pid) && Number.isInteger(v.port) && isStr(v.token)) return { pid: v.pid as number, port: v.port as number, token: v.token };
  } catch {
    // absent or unreadable: serve is not running
  }
  return undefined;
}

/** Removes bridge.json only while it still holds this serve's own pid and token (another serve may have replaced it). */
export function removeBridgeInfo(root: string, own: BridgeInfo): void {
  const now = readBridgeInfo(root);
  if (now === undefined || now.pid !== own.pid || now.token !== own.token || !existsSync(infoPath(root))) return;
  unlinkSync(infoPath(root));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ---- the client ----

export interface ControlConnectOptions {
  /** How long to wait for the bridge's first status (default 1000 ms). */
  timeoutMs?: number;
  /** How long close() waits for outstanding confirmations (default 1000 ms). */
  settleMs?: number;
  log?: (line: string) => void;
}

/**
 * The GameLink a CLI call uses while `serve` runs: everything goes through the bridge's control socket, so
 * the bridge is the only writer of the snapshot and outbox. Envelopes the bridge never confirmed (it died,
 * or the socket dropped) are written through StoreLink at close(), idempotently by envelope id.
 */
export class ControlLink implements GameLink {
  /** Ids of the envelopes written through the store fallback (empty while the bridge handled everything). */
  readonly fellBack: string[] = [];
  readonly #ws: WebSocket;
  readonly #fallback: StoreLink;
  readonly #clock: Clock;
  readonly #log: (line: string) => void;
  readonly #settleMs: number;
  readonly #status = new Map<string, boolean>();
  readonly #pending = new Map<string, { gameId: string; envelope: Envelope<"intent" | "call_summary"> }>();
  readonly #asks = new Map<string, { resolve: (a: string | undefined) => void; timer: NodeJS.Timeout }>();
  #onStatus: (() => void) | undefined;
  #onSettled: (() => void) | undefined;

  private constructor(ws: WebSocket, fallback: StoreLink, clock: Clock, opts: ControlConnectOptions) {
    this.#ws = ws;
    this.#fallback = fallback;
    this.#clock = clock;
    this.#log = opts.log ?? ((line) => process.stderr.write(`[ringside] ${line}\n`));
    this.#settleMs = opts.settleMs ?? 1000;
    ws.on("message", (data) => this.#onMessage(data.toString()));
    ws.on("error", () => {});
    ws.on("close", () => this.#dropped());
  }

  /** Connects to the running bridge, or resolves undefined: no bridge.json, process gone, refused, or silent for ~1 s. */
  static async connect(root: string, gameId: string, clock: Clock = systemClock, opts: ControlConnectOptions = {}): Promise<ControlLink | undefined> {
    const info = readBridgeInfo(root);
    if (info === undefined || !alive(info.pid)) return undefined;
    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/control`, { headers: { authorization: `Bearer ${info.token}` } });
    const link = new ControlLink(ws, new StoreLink(new FileStore(root), clock), clock, opts);
    const first = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), opts.timeoutMs ?? 1000);
      link.#onStatus = () => (clearTimeout(timer), resolve(true));
      ws.once("close", () => (clearTimeout(timer), resolve(false)));
      ws.once("open", () => ws.send(JSON.stringify({ op: "watch", game_id: gameId })));
    });
    if (await first) return link;
    ws.terminate();
    return undefined;
  }

  isConnected(gameId: string): boolean {
    return this.#status.get(gameId) === true;
  }

  deliver(gameId: string, type: "intent", body: Intent): string;
  deliver(gameId: string, type: "call_summary", body: CallSummary): string;
  deliver(gameId: string, type: "intent" | "call_summary", body: Intent | CallSummary): string {
    const envelope = makeEnvelope(type, body as never, this.#clock) as Envelope<"intent" | "call_summary">;
    if (this.#ws.readyState !== WebSocket.OPEN) return this.#writeThrough(gameId, envelope);
    this.#pending.set(envelope.id, { gameId, envelope });
    this.#ws.send(JSON.stringify({ op: "deliver", game_id: gameId, envelope }));
    return envelope.id;
  }

  ask(gameId: string, characterId: string, callId: string, question: string, timeoutMs = 1500): Promise<string | undefined> {
    if (this.#ws.readyState !== WebSocket.OPEN) return Promise.resolve(undefined);
    const req_id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => (this.#asks.delete(req_id), resolve(undefined)), timeoutMs + 250);
      this.#asks.set(req_id, { resolve, timer });
      this.#ws.send(JSON.stringify({ op: "ask", req_id, game_id: gameId, character_id: characterId, call_id: callId, question, timeout_ms: timeoutMs }));
    });
  }

  /** Waits briefly for the bridge's confirmations, writes every unconfirmed envelope to the store, closes the socket. */
  async close(): Promise<void> {
    if (this.#pending.size > 0 && this.#ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.#settleMs);
        this.#onSettled = () => (clearTimeout(timer), resolve());
      });
    }
    this.#flush();
    if (this.#ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.#ws.once("close", () => resolve());
      this.#ws.close();
      setTimeout(() => this.#ws.terminate(), 500).unref();
    });
  }

  #onMessage(raw: string): void {
    let m: Partial<ControlOut> & { op?: string };
    try {
      m = JSON.parse(raw) as typeof m;
    } catch {
      return;
    }
    if (m.op === "status" && typeof m.game_id === "string") {
      this.#status.set(m.game_id, (m as { connected?: unknown }).connected === true);
      this.#onStatus?.();
    } else if (m.op === "delivered" && typeof m.envelope_id === "string") {
      this.#pending.delete(m.envelope_id);
      if (this.#pending.size === 0) this.#onSettled?.();
    } else if (m.op === "refused" && typeof m.envelope_id === "string") {
      this.#pending.delete(m.envelope_id); // refused on purpose (closed verb): the store would refuse it too
      this.#log(`the bridge refused an envelope: ${String((m as { reason?: unknown }).reason)}`);
      if (this.#pending.size === 0) this.#onSettled?.();
    } else if (m.op === "answer" && typeof m.req_id === "string") {
      const ask = this.#asks.get(m.req_id);
      if (ask === undefined) return;
      clearTimeout(ask.timer);
      this.#asks.delete(m.req_id);
      ask.resolve(typeof m.answer === "string" ? m.answer : undefined);
    }
  }

  #dropped(): void {
    this.#status.clear();
    for (const ask of this.#asks.values()) (clearTimeout(ask.timer), ask.resolve(undefined));
    this.#asks.clear();
    this.#flush();
    this.#onSettled?.();
  }

  #flush(): void {
    for (const { gameId, envelope } of this.#pending.values()) this.#writeThrough(gameId, envelope, true);
    this.#pending.clear();
  }

  #writeThrough(gameId: string, envelope: Envelope<"intent" | "call_summary">, quiet = false): string {
    try {
      this.#fallback.deliverEnvelope(gameId, envelope);
      this.fellBack.push(envelope.id);
    } catch (err) {
      if (!quiet) throw err;
      this.#log(`could not queue an envelope: ${(err as Error).message}`);
    }
    return envelope.id;
  }
}
