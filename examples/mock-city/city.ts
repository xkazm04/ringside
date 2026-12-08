// A stand-in game for Ringside: a small harbour town with a harbour master and a florist.
// It speaks protocol v1 over the bridge's WebSocket like a real game would, so the bridge can be
// exercised end to end without one. Run: node examples/mock-city/city.ts [--port 7461] [--token t] [--every 20]
import { WebSocket } from "ws";
import { type Clock, systemClock } from "../../src/clock.ts";
import { makeEnvelope, parseEnvelope } from "../../src/protocol/envelope.ts";
import type {
  BodyOf,
  CallSummary,
  CharacterSheet,
  Envelope,
  Fact,
  Hello,
  Intent,
  IntentResult,
  MessageType,
  Query,
  Rating,
  WorldEvent,
} from "../../src/protocol/types.ts";

export const CITY_ID = "mock-city";

export interface MockCityOptions {
  url: string;
  token?: string;
  clock?: Clock;
  /** One scripted world_event every this many ms; 0 (default) sends none on its own. */
  eventEveryMs?: number;
  log?: (line: string) => void;
}

const SCRIPT: { kind: string; involved: string[]; summary: string; oblique?: string; rating: Rating; urgency: number }[] = [
  { kind: "shipment_late", involved: ["harbour_master"], summary: "The tulip freighter is stuck behind a storm front.", rating: 0, urgency: 3 },
  { kind: "bill_due", involved: ["florist"], summary: "The florist's rent is due on Friday.", rating: 1, urgency: 2 },
  { kind: "smuggling", involved: ["harbour_master"], summary: "Crates of contraband were found under the tulips.", oblique: "the crates nobody ordered", rating: 2, urgency: 4 },
  { kind: "violence", involved: ["florist", "harbour_master"], summary: "A dock fight left a man badly hurt.", rating: 3, urgency: 5 },
];

export class MockCity {
  cash = 300;
  shipment_day = 4;
  /** Every envelope the bridge sent, in arrival order. */
  readonly received: Envelope[] = [];
  readonly sheets: Record<string, CharacterSheet>;
  readonly #applied = new Set<string>(); // the game dedupes bridge envelopes by id
  readonly #opts: MockCityOptions;
  readonly #clock: Clock;
  readonly #log: (line: string) => void;
  #ws: WebSocket | undefined;
  #timer: NodeJS.Timeout | undefined;
  #nextEvent = 0;

  constructor(opts: MockCityOptions) {
    this.#opts = opts;
    this.#clock = opts.clock ?? systemClock;
    this.#log = opts.log ?? ((line) => process.stderr.write(`[mock-city] ${line}\n`));
    this.sheets = initialSheets();
  }

  hello(): Hello {
    const hello: Hello = {
      game_id: CITY_ID,
      protocol: 1,
      verbs: [
        { verb: "delay_delivery", args: { days: "int" } },
        { verb: "pay", args: { amount: "int" } },
        { verb: "warn", args: { who: "string" } },
        { verb: "refuse", args: {} },
      ],
      limits: { max_delay_delivery_days: 7, max_pay_amount: 500 },
      now_game: `day ${this.shipment_day - 3}`,
    };
    if (this.#opts.token !== undefined) hello.token = this.#opts.token;
    return hello;
  }

  /**
   * Opens the socket, sends hello and both sheets; resolves once the bridge says welcome.
   * May be called again after the socket closed: state (cash, shipment day, memory, applied envelope ids) is kept.
   */
  connect(): Promise<void> {
    clearInterval(this.#timer); // never two event timers
    const ws = new WebSocket(this.#opts.url);
    this.#ws = ws;
    return new Promise((resolve, reject) => {
      ws.once("error", reject);
      ws.on("open", () => {
        this.#send("hello", this.hello());
        for (const sheet of Object.values(this.sheets)) this.#send("character_sheet", sheet);
      });
      ws.on("message", (data) => {
        const env = this.#onFrame(data.toString());
        if (env?.type === "welcome") {
          ws.off("error", reject);
          ws.on("error", (err) => this.#log(`socket error: ${err.message}`));
          resolve();
        }
      });
      ws.on("close", () => {
        if (this.#ws === ws) clearInterval(this.#timer);
        reject(new Error("closed before welcome"));
      });
      const every = this.#opts.eventEveryMs ?? 0;
      if (every > 0) this.#timer = setInterval(() => this.sendNextEvent(), every);
    });
  }

  /** Resolves when the socket closes, from either side. */
  closed(): Promise<void> {
    const ws = this.#ws;
    if (ws === undefined || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => ws.once("close", () => resolve()));
  }

  close(): Promise<void> {
    clearInterval(this.#timer);
    const ws = this.#ws;
    if (ws === undefined || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      ws.once("close", () => resolve());
      ws.close();
    });
  }

  /** Sends the next scripted event; the script cycles through ratings 0..3 to exercise the content gate. */
  sendNextEvent(): WorldEvent {
    const n = this.#nextEvent++;
    const step = SCRIPT[n % SCRIPT.length]!;
    const event: WorldEvent = { id: `evt-${n + 1}`, ...step };
    this.#send("world_event", event);
    return event;
  }

  #onFrame(raw: string): Envelope | undefined {
    const parsed = parseEnvelope(raw);
    if (!parsed.ok) {
      this.#log(`bad frame from bridge: ${parsed.error}`);
      return undefined;
    }
    const env = parsed.envelope;
    this.received.push(env);
    switch (env.type) {
      case "intent":
      case "call_summary":
        this.#onOutboxEnvelope(env as Envelope<"intent" | "call_summary">);
        break;
      case "query":
        this.#onQuery((env as Envelope<"query">).body);
        break;
      case "error":
        this.#log(`bridge error: ${JSON.stringify(env.body)}`);
        break;
      default:
        break;
    }
    return env;
  }

  #onOutboxEnvelope(env: Envelope<"intent" | "call_summary">): void {
    if (!this.#applied.has(env.id)) {
      this.#applied.add(env.id);
      if (env.type === "intent") this.#send("intent_result", this.#decide(env.body as Intent));
      else this.#remember(env.body as CallSummary);
    }
    this.#send("ack", { ids: [env.id] }); // a resent envelope is acked again, never applied twice
  }

  /** The game decides: the binding answer to an intent. */
  #decide(intent: Intent): IntentResult {
    const name = this.sheets[intent.character_id]?.name ?? intent.character_id;
    const answer = (accepted: boolean, reason: string, facts: string[]): IntentResult => ({
      intent_id: intent.intent_id,
      accepted,
      reason,
      new_facts: facts.map((text): Fact => ({ text, source: "mock-city" })),
    });
    switch (intent.verb) {
      case "delay_delivery": {
        const days = intent.args.days as number;
        if (days < 1) return answer(false, "a delay needs at least one day", []);
        this.shipment_day += days;
        return answer(true, `shipment moved by ${days} days`, [`The tulip shipment now arrives on day ${this.shipment_day}.`]);
      }
      case "pay": {
        const amount = intent.args.amount as number;
        if (amount > this.cash) return answer(false, `only ${this.cash} in the till`, []);
        this.cash -= amount;
        return answer(true, `paid ${amount}`, [`${name} paid ${amount}; ${this.cash} left in the till.`]);
      }
      case "warn":
        return answer(true, "warning passed on", [`${name} warned ${String(intent.args.who)}.`]);
      case "refuse":
        return answer(true, "refused", [`${name} refused.`]);
      default:
        return answer(false, `unknown verb ${intent.verb}`, []);
    }
  }

  #remember(summary: CallSummary): void {
    const sheet = this.sheets[summary.character_id];
    if (sheet === undefined) return;
    const at = this.#clock.now().toISOString();
    for (const note of summary.memory_notes) sheet.memory.push({ at, note });
    for (const p of summary.promises) sheet.promises.push({ at, by: p.by, text: p.text });
  }

  #onQuery(query: Query): void {
    const q = query.question.toLowerCase();
    let answer = `Cash ${this.cash}; the tulip shipment arrives on day ${this.shipment_day}.`;
    if (q.includes("cash") || q.includes("money")) answer = `There is ${this.cash} in the till.`;
    else if (q.includes("ship") || q.includes("deliver")) answer = `The tulip shipment arrives on day ${this.shipment_day}.`;
    this.#send("query_result", { query_id: query.query_id, answer });
  }

  #send<T extends MessageType>(type: T, body: BodyOf<T>): void {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(makeEnvelope(type, body, this.#clock)));
  }
}

function initialSheets(): Record<string, CharacterSheet> {
  return {
    harbour_master: {
      id: "harbour_master",
      name: "Mara Quist",
      voice: "low, dry, unhurried; a smoker's laugh",
      language: "en",
      persona: "Harbour master of Saltmere for twenty years. Knows every hull by its creak.",
      wants: "The freighter docked without the customs office noticing what else it carries.",
      lies_about: "the extra crates on the manifest",
      facts: [{ text: "The tulip freighter is due on day 4.", source: "mock-city" }],
      memory: [],
      promises: [],
    },
    florist: {
      id: "florist",
      name: "Odile Fenn",
      voice: "quick, bright, a little breathless",
      language: "en",
      persona: "Runs the only flower shop on the quay. Owes money to half the street.",
      wants: "Her tulips before the spring market, and a week's grace on the rent.",
      facts: [{ text: "The shop needs the tulips for the spring market.", source: "mock-city" }],
      memory: [],
      promises: [],
    },
  };
}

export interface RunCityOptions {
  /** Wait between a lost (or failed) connection and the next attempt. */
  retryMs: number;
  /** Aborting stops the loop and closes the socket. */
  signal?: AbortSignal;
}

/** Sleeps `ms`, or less when `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });
}

/**
 * Keeps ONE city connected: connect, wait for the socket to close, wait `retryMs`, connect again.
 * The same instance reconnects, so its cash, shipment day and memory survive. Resolves after an abort.
 */
export async function runCity(city: MockCity, opts: RunCityOptions, log: (line: string) => void = (line) => process.stderr.write(`[mock-city] ${line}\n`)): Promise<void> {
  const { retryMs, signal } = opts;
  while (!signal?.aborted) {
    try {
      await city.connect();
      log("connected");
      await Promise.race([city.closed(), pause(2 ** 31 - 1, signal)]);
      if (!signal?.aborted) log(`bridge went away; reconnecting in ${retryMs} ms`);
    } catch (err) {
      log(`${(err as Error).message}; retrying in ${retryMs} ms`);
    }
    await pause(retryMs, signal);
  }
  await city.close();
}

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const port = Number(argValue("port") ?? process.env.RINGSIDE_PORT ?? 7461);
  const token = argValue("token") ?? process.env.RINGSIDE_TOKEN;
  const every = Number(argValue("every") ?? 20);
  const opts: MockCityOptions = { url: `ws://127.0.0.1:${port}`, eventEveryMs: every * 1000 };
  if (token !== undefined && token !== "") opts.token = token;
  const city = new MockCity(opts);
  process.stderr.write(`[mock-city] connecting to ${opts.url}; an event every ${every} s\n`);
  await runCity(city, { retryMs: 2000 });
}

if (import.meta.main) void main();
