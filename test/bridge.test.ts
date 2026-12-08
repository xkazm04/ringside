import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { type BridgeSnapshot, BridgeServer, MAX_EVENTS } from "../src/bridge/server.ts";
import { FakeClock } from "../src/clock.ts";
import { makeEnvelope } from "../src/protocol/envelope.ts";
import type { BodyOf, CallSummary, CharacterSheet, Envelope, Hello, Intent, MessageType, WorldEvent } from "../src/protocol/types.ts";
import { FileStore } from "../src/store/file_store.ts";
import { MemoryStore } from "../src/store/memory_store.ts";
import type { RingsideStore } from "../src/store/types.ts";

const clock = new FakeClock("2026-12-07T10:00:00.000Z");
const quiet = () => {};
/** Test gate: rating 0..1 passes, 2 is reduced to its oblique text, 3 is dropped. */
const gate = (e: WorldEvent): WorldEvent | undefined =>
  e.rating <= 1 ? e : e.rating === 2 ? { ...e, summary: e.oblique ?? "that business" } : undefined;

const HELLO: Hello = {
  game_id: "town",
  protocol: 1,
  verbs: [
    { verb: "pay", args: { amount: "int" } },
    { verb: "warn", args: { who: "string" } },
  ],
  limits: { max_pay_amount: 50 },
};
const SHEET: CharacterSheet = { id: "clerk", name: "Clerk", voice: "v", language: "en", persona: "p", wants: "w", facts: [], memory: [], promises: [] };
const intent = (id: string, args: Intent["args"] = { amount: 5 }, verb = "pay"): Intent => ({
  intent_id: id, call_id: "call-1", character_id: "clerk", verb, args, excerpt: "I'll pay.", precheck: "pass",
});
const summary = (callId: string): CallSummary => ({
  call_id: callId, character_id: "clerk", direction: "inbound", outcome: "completed", summary: "s", memory_notes: [], promises: [], intent_ids: [],
});
const event = (id: string, rating: 0 | 1 | 2 | 3 = 0): WorldEvent => ({ id, kind: "k", involved: ["clerk"], summary: `summary ${id}`, oblique: `oblique ${id}`, rating, urgency: 2 });

async function waitFor(what: string, cond: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A bare protocol client standing in for a game. */
class Client {
  readonly ws: WebSocket;
  readonly got: Envelope[] = [];
  closed = false;
  constructor(port: number, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
    this.ws.on("message", (d) => this.got.push(JSON.parse(d.toString()) as Envelope));
    this.ws.on("close", () => (this.closed = true));
    this.ws.on("error", () => {});
  }
  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }
  send<T extends MessageType>(type: T, body: BodyOf<T>): string {
    const env = makeEnvelope(type, body, clock);
    this.ws.send(JSON.stringify(env));
    return env.id;
  }
  of<T extends MessageType>(type: T): Envelope<T>[] {
    return this.got.filter((e) => e.type === type) as Envelope<T>[];
  }
  async hello(h: Hello = HELLO): Promise<void> {
    await this.open();
    this.send("hello", h);
    await waitFor("welcome", () => this.of("welcome").length > 0 || this.closed);
  }
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((r) => {
      this.ws.once("close", () => r());
      this.ws.close();
    });
  }
}

const running: { server: BridgeServer; clients: Client[] }[] = [];
afterEach(async () => {
  for (const r of running.splice(0)) {
    for (const c of r.clients) await c.close();
    await r.server.stop();
  }
});

async function setup(opts: { store?: RingsideStore; token?: string } = {}) {
  const store = opts.store ?? new MemoryStore();
  const server = new BridgeServer({ store, port: 0, clock, gate, log: quiet, ...(opts.token !== undefined ? { token: opts.token } : {}) });
  const { port } = await server.start();
  const entry = { server, clients: [] as Client[] };
  running.push(entry);
  const client = (headers?: Record<string, string>) => {
    const c = new Client(port, headers);
    entry.clients.push(c);
    return c;
  };
  return { store, server, port, client };
}

describe("BridgeServer handshake", () => {
  it("refuses an upgrade that carries an Origin header with HTTP 403", async () => {
    const { client } = await setup();
    const c = client({ origin: "http://evil.example" });
    const status = await new Promise<number>((resolve) => c.ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
    assert.equal(status, 403);
  });

  it("closes a connection whose first frame is not hello with error not_hello", async () => {
    const { client, store } = await setup();
    const c = client();
    await c.open();
    c.send("ack", { ids: [] });
    await waitFor("close", () => c.closed);
    assert.equal(c.of("error")[0]?.body.code, "not_hello");
    assert.deepEqual(store.listGames(), []);
  });

  it("closes a hello with the wrong or missing token with error bad_token", async () => {
    const { client, store } = await setup({ token: "s3cret" });
    const wrong = client();
    await wrong.hello({ ...HELLO, token: "guess" });
    await waitFor("close", () => wrong.closed);
    assert.equal(wrong.of("error")[0]?.body.code, "bad_token");
    const missing = client();
    await missing.hello();
    await waitFor("close", () => missing.closed);
    assert.equal(missing.of("error")[0]?.body.code, "bad_token");
    assert.deepEqual(store.listGames(), []);
    const right = client();
    await right.hello({ ...HELLO, token: "s3cret" });
    assert.equal(right.of("welcome").length, 1);
    assert.equal(store.getSnapshot("town")?.hello.token, undefined, "the token is never persisted");
  });

  it("closes a hello for another protocol version with error bad_protocol", async () => {
    const { client } = await setup();
    const c = client();
    await c.hello({ ...HELLO, protocol: 2 as 1 });
    await waitFor("close", () => c.closed);
    assert.equal(c.of("error")[0]?.body.code, "bad_protocol");
  });

  it("answers a malformed frame with bad_message and keeps the connection", async () => {
    const { client } = await setup();
    const c = client();
    await c.hello();
    c.ws.send("{not json");
    c.ws.send(JSON.stringify({ ...makeEnvelope("world_event", event("e1"), clock), body: { ...event("e1"), rating: 9 } }));
    c.send("welcome", { protocol: 1, pending: 0 }); // a bridge -> game type from the game
    await waitFor("three errors", () => c.of("error").length === 3);
    assert.deepEqual(c.of("error").map((e) => e.body.code), ["bad_message", "bad_message", "bad_message"]);
    assert.equal(c.closed, false);
    c.send("character_sheet", SHEET);
    await waitFor("still served", () => c.ws.readyState === WebSocket.OPEN);
  });

  it("stores hello and replies welcome with the pending count", async () => {
    const { client, store } = await setup();
    const c = client();
    await c.hello();
    assert.deepEqual(c.of("welcome")[0]?.body, { protocol: 1, pending: 0 });
    assert.deepEqual(store.getSnapshot("town")?.hello, HELLO);
  });
});

describe("BridgeServer snapshot", () => {
  it("replaces a character_sheet whole by id", async () => {
    const { client, store } = await setup();
    const c = client();
    await c.hello();
    c.send("character_sheet", { ...SHEET, lies_about: "the ledger", facts: [{ text: "old", source: "g" }] });
    c.send("character_sheet", { ...SHEET, facts: [{ text: "new", source: "g" }] });
    await waitFor("second sheet", () => store.getSnapshot("town")?.sheets.clerk?.facts[0]?.text === "new");
    assert.deepEqual(store.getSnapshot("town")?.sheets.clerk, { ...SHEET, facts: [{ text: "new", source: "g" }] });
  });

  it("gates world events, dedupes them by id, keeps the newest 200 and tells subscribers once per new event", async () => {
    const { client, store, server } = await setup();
    const heard: [string, string][] = [];
    server.onEvent((e, gameId) => heard.push([e.id, gameId]));
    const c = client();
    await c.hello();
    c.send("world_event", event("calm", 0));
    c.send("world_event", event("shady", 2));
    c.send("world_event", event("gory", 3));
    c.send("world_event", { ...event("calm", 1), summary: "calm, updated" });
    await waitFor("events", () => heard.length === 2 && store.getSnapshot("town")?.events.length === 2);
    await new Promise((r) => setTimeout(r, 20));
    const events = store.getSnapshot("town")!.events;
    assert.deepEqual(events.map((e) => [e.id, e.summary]), [["shady", "oblique shady"], ["calm", "calm, updated"]]);
    assert.deepEqual(heard, [["calm", "town"], ["shady", "town"]]);

    for (let i = 0; i < MAX_EVENTS + 5; i++) c.send("world_event", event(`n${i}`));
    await waitFor("cap", () => store.getSnapshot("town")?.events.at(-1)?.id === `n${MAX_EVENTS + 4}`);
    const capped = store.getSnapshot("town")!.events;
    assert.equal(capped.length, MAX_EVENTS);
    assert.equal(capped[0]?.id, "n5");
  });

  it("drops an event when the gate throws (fails closed)", async () => {
    const store = new MemoryStore();
    const server = new BridgeServer({ store, port: 0, clock, log: quiet, gate: () => { throw new Error("boom"); } });
    const { port } = await server.start();
    const c = new Client(port);
    running.push({ server, clients: [c] });
    await c.hello();
    c.send("world_event", event("e1"));
    c.send("character_sheet", SHEET);
    await waitFor("sheet after event", () => store.getSnapshot("town")?.sheets.clerk !== undefined);
    assert.deepEqual(store.getSnapshot("town")?.events, []);
  });

  it("persists the snapshot through FileStore: a new store and bridge on the same root carry on", async () => {
    const root = mkdtempSync(join(tmpdir(), "ringside-bridge-"));
    try {
      const first = await setup({ store: new FileStore(root) });
      const c = first.client();
      await c.hello();
      c.send("character_sheet", SHEET);
      c.send("world_event", event("e1"));
      await waitFor("stored", () => first.store.getSnapshot("town")?.events.length === 1);
      await c.close();
      await first.server.stop();

      const reopened = new FileStore(root);
      const snap = reopened.getSnapshot("town")!;
      assert.deepEqual(snap.hello, HELLO);
      assert.deepEqual(snap.sheets.clerk, SHEET);
      assert.deepEqual(snap.events.map((e) => e.id), ["e1"]);

      const second = await setup({ store: reopened });
      assert.equal(second.server.isConnected("town"), false);
      assert.throws(() => second.server.deliver("town", "intent", intent("x", {}, "dance")), /not declared/);
      const id = second.server.deliver("town", "intent", intent("i1"));
      assert.deepEqual(new FileStore(root).listOutbox("town").map((e) => e.id), [id]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("BridgeServer as GameLink", () => {
  it("refuses to deliver an intent the game's hello does not declare (closed verbs)", async () => {
    const { client, server, store } = await setup();
    assert.throws(() => server.deliver("town", "intent", intent("i0")), /never sent hello/);
    const c = client();
    await c.hello();
    assert.throws(() => server.deliver("town", "intent", intent("i1", {}, "bribe")), /verb "bribe" is not declared/);
    assert.throws(() => server.deliver("town", "intent", intent("i2", { amount: "5" })), /must be int/);
    assert.throws(() => server.deliver("town", "intent", intent("i3", { amount: 5, tip: 1 })), /no argument "tip"/);
    assert.throws(() => server.deliver("town", "intent", intent("i4", {})), /missing argument "amount"/);
    assert.deepEqual(store.listOutbox("town"), []);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(c.of("intent"), []);
  });

  it("sends a delivered envelope now when connected and keeps it until ack", async () => {
    const { client, server, store } = await setup();
    const c = client();
    await c.hello();
    assert.equal(server.isConnected("town"), true);
    const id = server.deliver("town", "intent", intent("i1"));
    await waitFor("intent", () => c.of("intent").length === 1);
    assert.equal(c.of("intent")[0]?.id, id);
    assert.deepEqual(store.listOutbox("town").map((e) => e.id), [id]);
    c.send("ack", { ids: [id] });
    await waitFor("ack", () => store.listOutbox("town").length === 0);
  });

  it("queues while offline, resends the outbox in order after reconnect, and clears it on ack", async () => {
    const { client, server, store } = await setup();
    const first = client();
    await first.hello();
    await first.close();
    await waitFor("offline", () => !server.isConnected("town"));
    const ids = [server.deliver("town", "intent", intent("i1")), server.deliver("town", "call_summary", summary("call-1")), server.deliver("town", "intent", intent("i2"))];

    const second = client();
    await second.hello();
    await waitFor("resend", () => second.got.length === 4);
    assert.deepEqual(second.got.map((e) => e.type), ["welcome", "intent", "call_summary", "intent"]);
    assert.equal(second.of("welcome")[0]?.body.pending, 3);
    assert.deepEqual(second.got.slice(1).map((e) => e.id), ids);

    second.send("ack", { ids: [ids[0]!, ids[2]!] });
    await waitFor("partial ack", () => store.listOutbox("town").length === 1);
    const third = client();
    await third.hello();
    await waitFor("resend again", () => third.got.length === 2);
    assert.deepEqual(third.got.map((e) => e.id).slice(1), [ids[1]]);
    third.send("ack", { ids: [ids[1]!] });
    await waitFor("empty", () => store.listOutbox("town").length === 0);
  });

  it("never enqueues a duplicate: the same intent_id or call_id returns the first envelope id", async () => {
    const { client, server, store } = await setup();
    const c = client();
    await c.hello();
    const a = server.deliver("town", "intent", intent("i1"));
    assert.equal(server.deliver("town", "intent", intent("i1")), a);
    const s = server.deliver("town", "call_summary", summary("call-1"));
    assert.equal(server.deliver("town", "call_summary", summary("call-1")), s);
    assert.equal(store.listOutbox("town").length, 2);
    c.send("ack", { ids: [a] });
    await waitFor("acked", () => store.listOutbox("town").length === 1);
    assert.equal(server.deliver("town", "intent", intent("i1")), a, "an acked intent is not sent again");
    assert.equal(store.listOutbox("town").length, 1);
  });

  it("keeps intent_result facts for the intent's character beside the sheet, even after the intent was acked, once", async () => {
    const { client, server, store } = await setup();
    const c = client();
    await c.hello();
    c.send("character_sheet", SHEET);
    await waitFor("sheet", () => store.getSnapshot("town")?.sheets.clerk !== undefined);
    const id = server.deliver("town", "intent", intent("i1", { amount: 80 }));
    c.send("ack", { ids: [id] });
    await waitFor("acked", () => store.listOutbox("town").length === 0);
    const result = { intent_id: "i1", accepted: false, reason: "only 20 in the till", new_facts: [{ text: "The till holds 20.", source: "game" }] };
    c.send("intent_result", result);
    c.send("intent_result", result);
    c.send("intent_result", { ...result, intent_id: "never-sent" });
    c.send("world_event", event("marker"));
    await waitFor("marker", () => store.getSnapshot("town")?.events.length === 1);
    assert.deepEqual(store.getSnapshot("town")?.result_facts?.clerk, [
      { text: "The till holds 20.", source: "game" },
      { text: "Result of pay: rejected - only 20 in the till", source: "intent_result" },
    ]);
    assert.equal((store.getSnapshot("town") as BridgeSnapshot).sent_intents?.[0]?.resolved, true);
    assert.deepEqual(store.getSnapshot("town")?.sheets.clerk?.facts, [], "the sheet itself is left as the game sent it");
    // A resent sheet replaces sheets.clerk whole; the result facts live beside it and survive.
    c.send("character_sheet", { ...SHEET, persona: "resent" });
    await waitFor("resent sheet", () => store.getSnapshot("town")?.sheets.clerk?.persona === "resent");
    assert.equal(store.getSnapshot("town")?.result_facts?.clerk?.length, 2);
  });

  it("ask resolves with the game's query_result", async () => {
    const { client, server } = await setup();
    const c = client();
    await c.hello();
    c.ws.on("message", (d) => {
      const env = JSON.parse(d.toString()) as Envelope;
      if (env.type === "query") {
        const q = (env as Envelope<"query">).body;
        c.send("query_result", { query_id: q.query_id, answer: `${q.character_id} says: 20 in the till` });
      }
    });
    assert.equal(await server.ask("town", "clerk", "call-1", "How much cash?"), "clerk says: 20 in the till");
    assert.equal(c.of("query")[0]?.body.question, "How much cash?");
  });

  it("ask resolves undefined when offline, on timeout, or when the game drops mid-ask", async () => {
    const { client, server } = await setup();
    assert.equal(await server.ask("town", "clerk", "call-1", "?"), undefined);
    const c = client();
    await c.hello();
    const started = Date.now();
    assert.equal(await server.ask("town", "clerk", "call-1", "?", 50), undefined);
    assert.ok(Date.now() - started >= 40);
    const pending = server.ask("town", "clerk", "call-1", "?", 10_000);
    await waitFor("query", () => c.of("query").length === 2);
    await c.close();
    assert.equal(await pending, undefined);
  });

  it("a newer connection for the same game replaces the older one", async () => {
    const { client, server } = await setup();
    const a = client();
    await a.hello();
    const b = client();
    await b.hello();
    await waitFor("old closed", () => a.closed);
    assert.equal(server.isConnected("town"), true);
    server.deliver("town", "intent", intent("i1"));
    await waitFor("to newer", () => b.of("intent").length === 1);
    assert.equal(a.of("intent").length, 0);
  });
});
