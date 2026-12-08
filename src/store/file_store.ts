import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Envelope } from "../protocol/types.ts";
import type { CallPlan, OutboundLedger } from "../rules/types.ts";
import type { GameSnapshot, RecallRecord, RingsideStore, TranscriptLine } from "./types.ts";

type OutboxEnvelope = Envelope<"intent" | "call_summary">;

const DIRS = ["snapshots", "outbox", "ledgers", "plans", "transcripts", "recall"] as const;
type Dir = (typeof DIRS)[number];

/** `RINGSIDE_HOME`, else `<cwd>/.ringside-data`. */
export function ringsideHome(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const home = env.RINGSIDE_HOME;
  return home !== undefined && home !== "" ? home : join(cwd, ".ringside-data");
}

/**
 * One JSON file per record under `root/<kind>/`. Every write goes to a temp file first and is renamed
 * over the target, so a crash leaves either the old or the new file, never half of one.
 * A new instance on the same root sees everything an earlier one wrote.
 */
export class FileStore implements RingsideStore {
  readonly root: string;

  constructor(root: string = ringsideHome()) {
    this.root = root;
    for (const d of DIRS) mkdirSync(join(root, d), { recursive: true });
  }

  getSnapshot(gameId: string): GameSnapshot | undefined {
    return this.#read<GameSnapshot>("snapshots", gameId);
  }
  putSnapshot(snapshot: GameSnapshot): void {
    this.#write("snapshots", snapshot.game_id, snapshot);
  }
  listGames(): string[] {
    return this.#list("snapshots");
  }

  enqueueOutbox(gameId: string, envelope: OutboxEnvelope): void {
    const list = this.listOutbox(gameId);
    if (list.some((e) => e.id === envelope.id)) return;
    list.push(envelope);
    this.#write("outbox", gameId, list);
  }
  listOutbox(gameId: string): OutboxEnvelope[] {
    return this.#read<OutboxEnvelope[]>("outbox", gameId) ?? [];
  }
  ackOutbox(gameId: string, envelopeIds: string[]): void {
    const drop = new Set(envelopeIds);
    const list = this.listOutbox(gameId);
    const kept = list.filter((e) => !drop.has(e.id));
    if (kept.length !== list.length) this.#write("outbox", gameId, kept);
  }

  getLedger(playerId: string): OutboundLedger | undefined {
    return this.#read<OutboundLedger>("ledgers", playerId);
  }
  putLedger(playerId: string, ledger: OutboundLedger): void {
    this.#write("ledgers", playerId, ledger);
  }

  putPlan(plan: CallPlan): void {
    this.#write("plans", plan.plan_id, plan);
  }
  getPlan(planId: string): CallPlan | undefined {
    return this.#read<CallPlan>("plans", planId);
  }
  listPlans(): CallPlan[] {
    const plans = this.#list("plans").flatMap((id) => this.getPlan(id) ?? []);
    return plans.sort((a, b) => (a.created_at === b.created_at ? cmp(a.plan_id, b.plan_id) : cmp(a.created_at, b.created_at)));
  }

  getRecall(gameId: string, characterId: string): RecallRecord | undefined {
    return this.#read<RecallRecord>("recall", recallKey(gameId, characterId), true);
  }
  putRecall(gameId: string, characterId: string, recall: RecallRecord): void {
    this.#write("recall", recallKey(gameId, characterId), recall, true);
  }

  appendTranscript(callId: string, line: TranscriptLine): void {
    const lines = this.getTranscript(callId);
    lines.push({ ...line });
    this.#write("transcripts", callId, lines);
  }
  getTranscript(callId: string): TranscriptLine[] {
    return this.#read<TranscriptLine[]>("transcripts", callId) ?? [];
  }

  #path(dir: Dir, id: string, encoded: boolean): string {
    return join(this.root, dir, `${encoded ? id : encodeId(id)}.json`);
  }

  #read<T>(dir: Dir, id: string, encoded = false): T | undefined {
    const file = this.#path(dir, id, encoded);
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, "utf8")) as T;
  }

  #write(dir: Dir, id: string, value: unknown, encoded = false): void {
    const file = this.#path(dir, id, encoded);
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(tmp, "w");
    try {
      writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameWithRetry(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  #list(dir: Dir): string[] {
    return readdirSync(join(this.root, dir))
      .filter((f) => f.endsWith(".json"))
      .map((f) => decodeURIComponent(f.slice(0, -".json".length)))
      .sort(cmp);
  }
}

/** Game and character encoded separately and joined with `~`, which encodeId never emits, so no two pairs collide. */
function recallKey(gameId: string, characterId: string): string {
  return `${encodeId(gameId)}~${encodeId(characterId)}`;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * File-name-safe and case-safe (Windows and macOS file systems fold case): lowercase letters, digits,
 * `_` and `-` stay; every other UTF-8 byte, uppercase letters included, becomes `%XX`. Reversible with
 * decodeURIComponent. Reserved Windows device names get their first letter escaped.
 */
export function encodeId(id: string): string {
  if (id === "") throw new Error("FileStore: empty id");
  let out = "";
  for (const byte of new TextEncoder().encode(id)) {
    const ch = String.fromCharCode(byte);
    out += /[a-z0-9_-]/.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  if (WINDOWS_RESERVED.test(out)) out = `%${out.charCodeAt(0).toString(16).toUpperCase()}${out.slice(1)}`;
  return out;
}

/** On Windows a rename onto a file another process (an indexer, an antivirus) holds open can fail for a moment. */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
    }
  }
}
