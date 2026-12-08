#!/usr/bin/env node
// The ringside CLI. stdout carries what the user asked for (call text, RING lines, JSON plans, codes);
// every log goes to stderr. Exit codes: 0 ok, 1 usage or runtime error, 2 no model key.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { ControlLink, readBridgeInfo, removeBridgeInfo, writeBridgeInfo } from "../bridge/control.ts";
import type { GameLink } from "../bridge/link.ts";
import { BridgeServer, DEFAULT_PORT } from "../bridge/server.ts";
import { directorTick, expireRinging, missPlan, planNow, ringingPlan } from "../call/plans.ts";
import { CallSession, DEFAULT_PLAYER } from "../call/session.ts";
import { StoreLink } from "../call/store_link.ts";
import { systemClock } from "../clock.ts";
import { AnthropicPerformer, MissingApiKeyError } from "../performer/anthropic.ts";
import type { Performer } from "../performer/types.ts";
import { FakePhone, FakeSms } from "../rules/fakes.ts";
import type { CallPlan } from "../rules/types.ts";
import { FileStore, ringsideHome } from "../store/file_store.ts";
import type { RingsideStore } from "../store/types.ts";
import { phoneCommand } from "./phone.ts";
import { type StatusOptions, statusLines } from "./status.ts";
import { talk } from "./talk.ts";
import { USAGE, UsageError } from "./usage.ts";

const out = (line: string) => process.stdout.write(`${line}\n`);
const log = (line: string) => process.stderr.write(`${line}\n`);

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "serve":
      return serve(rest);
    case "call":
      return call(rest);
    case "answer":
      return answer(rest);
    case "miss":
      return miss(rest);
    case "director":
      return director(rest);
    case "status":
      return status(rest);
    case "phone":
      return phoneCommand({ store: new FileStore(), sms: new FakeSms(), clock: systemClock, playerId: DEFAULT_PLAYER, out }, rest);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      out(USAGE);
      return command === undefined ? 1 : 0;
    default:
      throw new UsageError(`unknown command "${command}"\n\n${USAGE}`);
  }
}

function parse(args: string[], options: Record<string, { type: "string" | "boolean" }>): { values: Record<string, string | boolean | undefined>; positionals: string[] } {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

function minutesFromEnv(): number {
  const raw = process.env.RINGSIDE_DIRECTOR_MINUTES;
  const minutes = raw === undefined || raw === "" ? 30 : Number(raw);
  if (!(minutes > 0)) throw new UsageError(`RINGSIDE_DIRECTOR_MINUTES must be a positive number, not ${raw}`);
  return minutes;
}

function ringSecondsFromEnv(): number {
  const raw = process.env.RINGSIDE_RING_SECONDS;
  const seconds = raw === undefined || raw === "" ? 60 : Number(raw);
  if (!(seconds > 0)) throw new UsageError(`RINGSIDE_RING_SECONDS must be a positive number, not ${raw}`);
  return seconds;
}

function portFrom(value: string | boolean | undefined): number {
  const raw = typeof value === "string" ? value : (process.env.RINGSIDE_PORT ?? String(DEFAULT_PORT));
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`bad port ${raw}`);
  return port;
}

async function serve(args: string[]): Promise<number> {
  const { values } = parse(args, { port: { type: "string" } });
  const store = new FileStore();
  const token = process.env.RINGSIDE_TOKEN;
  const minutes = minutesFromEnv();
  const ringSeconds = ringSecondsFromEnv();
  const controlToken = randomBytes(32).toString("hex");
  const bridge = new BridgeServer({ store, port: portFrom(values.port), controlToken, ...(token !== undefined && token !== "" ? { token } : {}) });
  bridge.onEvent((e, gameId) => log(`[ringside] ${gameId} event ${e.id} (${e.kind}, urgency ${e.urgency}): ${e.summary}`));
  const { port } = await bridge.start();
  const info = { pid: process.pid, port, token: controlToken };
  writeBridgeInfo(store.root, info); // lets `call` / `answer` / `miss` reach this bridge
  log(`[ringside] bridge on ws://127.0.0.1:${port}${token ? " (token required)" : ""}; data in ${store.root}; director every ${minutes} min; a ring unanswered for ${ringSeconds} s counts as missed`);
  const phone = new FakePhone();
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const plan of await directorTick({ store, phone, clock: systemClock, playerId: DEFAULT_PLAYER })) announce(plan);
    } catch (err) {
      log(`[ringside] director tick failed: ${(err as Error).message}`);
    } finally {
      busy = false;
    }
  };
  const sms = new FakeSms();
  const expire = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const { plan, smsSent } of await expireRinging({ store, link: bridge, sms, clock: systemClock, playerId: DEFAULT_PLAYER }, ringSeconds)) {
        log(`[ringside] plan ${plan.plan_id} (${plan.character_id}) rang out: missed${smsSent ? "; one SMS sent" : "; no SMS"}`);
      }
    } catch (err) {
      log(`[ringside] ring expiry failed: ${(err as Error).message}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), minutes * 60_000);
  const expiryTimer = setInterval(() => void expire(), Math.min(5, ringSeconds) * 1000);
  void expire(); // rings left over from an earlier run expire on the first check
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  clearInterval(timer);
  clearInterval(expiryTimer);
  await bridge.stop();
  removeBridgeInfo(store.root, info);
  log("[ringside] stopped");
  return 0;
}

/** RING lines go to `ring` (stdout under serve; stderr under director --place, whose stdout is JSON lines). */
function announce(plan: CallPlan, ring: (line: string) => void = out): void {
  if (plan.status === "ringing") ring(`RING ${plan.plan_id} ${plan.character_id} - answer with: ringside answer ${plan.plan_id}`);
  else log(`[ringside] plan ${plan.plan_id} (${plan.character_id}) ${plan.status}${plan.blocked_by ? ` by ${plan.blocked_by}` : ""}`);
}

/** The game holding `characterId`: --game when given, else the only stored game with that character. */
function resolveGame(store: RingsideStore, characterId: string, game: string | undefined): string {
  if (game !== undefined) return game;
  const games = store.listGames().filter((id) => store.getSnapshot(id)?.sheets[characterId] !== undefined);
  if (games.length === 1) return games[0]!;
  if (games.length === 0) throw new UsageError(`no stored game has a character "${characterId}" (has the game connected to ringside serve?)`);
  throw new UsageError(`"${characterId}" exists in ${games.join(", ")}: pick one with --game`);
}

/** The live control link when `serve` is running, else the outbox-writing StoreLink; logs which. */
async function chooseLink(store: FileStore, gameId: string): Promise<GameLink> {
  const live = await ControlLink.connect(store.root, gameId, systemClock);
  if (live === undefined) {
    log("[ringside] serve is not running; requests wait in the outbox");
    return new StoreLink(store, systemClock);
  }
  log(live.isConnected(gameId) ? "[ringside] live: the game is connected through serve" : "[ringside] serve is running; the game is offline");
  return live;
}

async function runSession(store: FileStore, performer: Performer, opts: { gameId: string; characterId: string; plan?: CallPlan }): Promise<number> {
  const link = await chooseLink(store, opts.gameId);
  const session = new CallSession({
    store,
    link,
    performer,
    clock: systemClock,
    gameId: opts.gameId,
    characterId: opts.characterId,
    direction: opts.plan !== undefined ? "outbound" : "inbound",
    ...(opts.plan !== undefined ? { plan: opts.plan } : {}),
    onText: (chunk) => process.stdout.write(chunk),
  });
  const interactive = process.stdin.isTTY === true;
  if (interactive) log(`[ringside] on the line with ${session.sheet.name}; /hangup to end`);
  let fatal = false;
  try {
    ({ fatal } = await talk(session, { input: process.stdin, write: (t) => process.stdout.write(t), log, interactive }));
  } finally {
    await link.close?.();
  }
  return fatal ? 1 : 0;
}

async function call(args: string[]): Promise<number> {
  const { values, positionals } = parse(args, { game: { type: "string" } });
  const characterId = positionals[0];
  if (characterId === undefined || positionals.length > 1) throw new UsageError("call <character_id> [--game ID]");
  const performer = await AnthropicPerformer.fromEnv(); // no key: exit 2 before anything else
  const store = new FileStore();
  const gameId = resolveGame(store, characterId, typeof values.game === "string" ? values.game : undefined);
  return runSession(store, performer, { gameId, characterId });
}

async function answer(args: string[]): Promise<number> {
  const { positionals } = parse(args, {});
  if (positionals.length !== 1) throw new UsageError("answer <plan_id>");
  const performer = await AnthropicPerformer.fromEnv();
  const store = new FileStore();
  const plan = ringingPlan(store, positionals[0]!);
  return runSession(store, performer, { gameId: plan.game_id, characterId: plan.character_id, plan });
}

async function miss(args: string[]): Promise<number> {
  const { positionals } = parse(args, {});
  if (positionals.length !== 1) throw new UsageError("miss <plan_id>");
  const store = new FileStore();
  const planId = positionals[0]!;
  const link = await chooseLink(store, ringingPlan(store, planId).game_id); // an unknown or stale plan fails here, before any link
  const deps = { store, link, sms: new FakeSms(), clock: systemClock, playerId: DEFAULT_PLAYER };
  let result: Awaited<ReturnType<typeof missPlan>>;
  try {
    result = await missPlan(deps, planId);
  } finally {
    await link.close?.();
  }
  out(`missed ${result.plan.plan_id} (${result.plan.character_id}); ${result.smsSent ? "one SMS sent" : "no SMS (one was already sent since the last inbound call)"}`);
  return 0;
}

/** Read-only report. Without a data directory it prints where data would live and creates nothing. */
async function status(args: string[]): Promise<number> {
  parse(args, {});
  const root = ringsideHome();
  if (!existsSync(root)) {
    out(`no data yet: nothing under ${root} (it is created when serve or a call first runs)`);
    return 0;
  }
  const store = new FileStore(root);
  const games = store.listGames();
  let serve: StatusOptions["serve"];
  const info = readBridgeInfo(root);
  const connected: Record<string, boolean> = {};
  for (const id of games.length > 0 ? games : ["-"]) {
    const link = await ControlLink.connect(root, id, systemClock, { log });
    if (link === undefined) break;
    connected[id] = link.isConnected(id);
    await link.close();
    if (info !== undefined) serve = { pid: info.pid, port: info.port, connected };
  }
  for (const line of statusLines(store, { clock: systemClock, ...(serve !== undefined ? { serve } : {}) })) out(line);
  return 0;
}

async function director(args: string[]): Promise<number> {
  const { values } = parse(args, { once: { type: "boolean" }, game: { type: "string" }, place: { type: "boolean" } });
  if (values.once !== true) throw new UsageError("director --once [--game ID] [--place]  (the recurring director runs inside serve)");
  const store = new FileStore();
  const gameId = typeof values.game === "string" ? values.game : undefined;
  if (gameId !== undefined && store.getSnapshot(gameId) === undefined) throw new UsageError(`no stored game ${gameId}`);
  if (values.place === true) {
    const placed = await directorTick({ store, phone: new FakePhone(), clock: systemClock, playerId: DEFAULT_PLAYER, ...(gameId !== undefined ? { gameId } : {}) });
    for (const plan of placed) {
      out(JSON.stringify(plan));
      announce(plan, log);
    }
    return 0;
  }
  for (const plan of planNow(store, systemClock, gameId)) out(JSON.stringify(plan));
  return 0;
}

/** A `.env` in the working directory fills variables the environment does not set (the environment wins). */
export function loadDotEnv(path = ".env"): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

if (import.meta.main) {
  loadDotEnv();
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      if (err instanceof MissingApiKeyError) {
        log(`ringside: ${err.message}`);
        process.exitCode = 2;
      } else if (err instanceof UsageError) {
        log(`ringside: ${err.message}`);
        process.exitCode = 1;
      } else {
        log(`ringside: ${(err as Error).message ?? String(err)}`);
        process.exitCode = 1;
      }
    },
  );
}
