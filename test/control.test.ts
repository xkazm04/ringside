import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { ControlLink, readBridgeInfo, removeBridgeInfo, writeBridgeInfo } from "../src/bridge/control.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import { CallSession } from "../src/call/session.ts";
import { fallbackSummary } from "../src/call/summary.ts";
import { FakeClock } from "../src/clock.ts";
import { ScriptedPerformer } from "../src/performer/scripted.ts";
import type { CallSummary, Intent } from "../src/protocol/types.ts";
import { FileStore } from "../src/store/file_store.ts";
import { CITY_ID, MockCity } from "../examples/mock-city/city.ts";

const clock = new FakeClock("2026-12-08T10:00:00.000Z");
const quiet = () => {};
const TOKEN = "control-secret";

async function waitFor(what: string, cond: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function rig() {
  const root = mkdtempSync(join(tmpdir(), "ringside-control-"));
  dirs.push(root);
  const store = new FileStore(root);
  const bridge = new BridgeServer({ store, port: 0, controlToken: TOKEN, clock, log: quiet });
  const { port } = await bridge.start();
  cleanups.push(() => bridge.stop());
  writeBridgeInfo(root, { pid: process.pid, port, token: TOKEN });
  const city = new MockCity({ url: `ws://127.0.0.1:${port}`, clock, log: quiet });
  await city.connect();
  cleanups.push(() => city.close());
  await waitFor("sheets stored", () => store.getSnapshot(CITY_ID)?.sheets.harbour_master !== undefined);
  return { root, store, bridge, city, port };
}

const toolCall = (id: string, name: string, input: Record<string, unknown>) => ({ id, name, input });

function callOn(store: FileStore, link: ControlLink, performer: ScriptedPerformer): CallSession {
  return new CallSession({ store, link, performer, clock, gameId: CITY_ID, characterId: "harbour_master", direction: "inbound", summarize: async (i) => fallbackSummary(i) });
}

describe("ControlLink end to end", () => {
  it("asks the live game, delivers an intent whose result is applied, and delivers the call summary", async () => {
    const { root, store, city } = await rig();
    const link = await ControlLink.connect(root, CITY_ID, clock, { log: quiet });
    assert.ok(link);
    assert.equal(link.isConnected(CITY_ID), true);
    const performer = new ScriptedPerformer([
      { text: "Harbour office." },
      { toolCalls: [toolCall("l1", "lookup", { question: "how much cash?" }), toolCall("t1", "request_intent", { verb: "pay", args: { amount: 40 }, excerpt: "pay the dockers 40" })] },
      { text: "If the money's there, Friday." },
    ]);
    const call = callOn(store, link, performer);
    await call.open();
    await call.say("How much cash is there? Pay the dockers 40.");
    const results = performer.inputs[2]!.history.at(-1)!;
    if (results.role !== "tool_results") throw new Error("expected tool results");
    const lookup = JSON.parse(results.results[0]!.content) as { source: string; answer: string };
    assert.equal(lookup.source, "game");
    assert.match(lookup.answer, /300 in the till/);

    await waitFor("the city paid", () => city.cash === 260);
    await waitFor("intent_result kept for the character", () =>
      (store.getSnapshot(CITY_ID)!.result_facts?.harbour_master ?? []).some((f) => f.text.includes("paid 40")),
    );

    const summary = await call.hangUp("completed");
    await link.close();
    const got = city.received.find((e) => e.type === "call_summary");
    assert.ok(got, "the city received the call summary");
    assert.equal((got.body as CallSummary).call_id, summary.call_id);
    assert.equal(city.received.filter((e) => e.type === "intent").length, 1);
    assert.deepEqual(link.fellBack, [], "the bridge handled everything: no fallback write");
  });

  it("falls back to the store outbox, exactly once, when the bridge dies mid-call", async () => {
    const { root, store, bridge, city } = await rig();
    const link = await ControlLink.connect(root, CITY_ID, clock, { log: quiet, settleMs: 200 });
    assert.ok(link);
    await city.close();
    await bridge.stop();
    await waitFor("link sees the loss", () => !link.isConnected(CITY_ID) && link.fellBack.length === 0);
    const intent: Intent = { intent_id: "i-1", call_id: "c-1", character_id: "harbour_master", verb: "warn", args: { who: "customs" }, excerpt: "warn", precheck: "pass" };
    const summary: CallSummary = { call_id: "c-1", character_id: "harbour_master", direction: "inbound", outcome: "hung_up", summary: "s", memory_notes: [], promises: [], intent_ids: ["i-1"] };
    const intentEnvelope = link.deliver(CITY_ID, "intent", intent);
    link.deliver(CITY_ID, "call_summary", summary);
    await link.close();
    await link.close(); // idempotent
    const outbox = store.listOutbox(CITY_ID);
    assert.equal(outbox.length, 2);
    assert.equal(outbox.filter((e) => e.id === intentEnvelope).length, 1);
    assert.equal(store.getSnapshot(CITY_ID)!.sent_intents?.length, 1);
  });

  it("resolves undefined for no bridge.json, a malformed one, a dead pid, and a refused connection", async () => {
    const root = mkdtempSync(join(tmpdir(), "ringside-control-"));
    dirs.push(root);
    assert.equal(await ControlLink.connect(root, "g", clock, { log: quiet }), undefined);
    writeFileSync(join(root, "bridge.json"), "{not json");
    assert.equal(await ControlLink.connect(root, "g", clock, { log: quiet }), undefined);
    writeBridgeInfo(root, { pid: 2 ** 22 + 12345, port: 1, token: TOKEN });
    assert.equal(await ControlLink.connect(root, "g", clock, { log: quiet }), undefined);
    writeBridgeInfo(root, { pid: process.pid, port: 1, token: TOKEN }); // alive pid, nothing listening
    assert.equal(await ControlLink.connect(root, "g", clock, { log: quiet, timeoutMs: 500 }), undefined);
  });

  it("removes bridge.json only while it still holds its own pid and token", () => {
    const root = mkdtempSync(join(tmpdir(), "ringside-control-"));
    dirs.push(root);
    const mine = { pid: process.pid, port: 5, token: "mine" };
    writeBridgeInfo(root, mine);
    assert.deepEqual(readBridgeInfo(root), mine);
    writeBridgeInfo(root, { ...mine, token: "newer serve" });
    removeBridgeInfo(root, mine);
    assert.ok(existsSync(join(root, "bridge.json")), "a replaced file is left alone");
    removeBridgeInfo(root, { ...mine, token: "newer serve" });
    assert.equal(existsSync(join(root, "bridge.json")), false);
  });
});

describe("the /control upgrade", () => {
  const open = (port: number, headers: Record<string, string>) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/control`, { headers });
      ws.on("open", () => (ws.close(), resolve("open")));
      ws.on("unexpected-response", (_req, res) => resolve(`http ${res.statusCode}`));
      ws.on("error", () => {});
    });

  it("refuses a missing or wrong token with 401, and any Origin with 403; the right token opens", async () => {
    const { port } = await rig();
    assert.equal(await open(port, {}), "http 401");
    assert.equal(await open(port, { authorization: "Bearer nope" }), "http 401");
    assert.equal(await open(port, { authorization: `Bearer ${TOKEN}`, origin: "http://evil.example" }), "http 403");
    assert.equal(await open(port, { authorization: `Bearer ${TOKEN}` }), "open");
  });

  it("is refused outright when the server has no controlToken, and game connections are unaffected", async () => {
    const root = mkdtempSync(join(tmpdir(), "ringside-control-"));
    dirs.push(root);
    const store = new FileStore(root);
    const bridge = new BridgeServer({ store, port: 0, clock, log: quiet });
    const { port } = await bridge.start();
    cleanups.push(() => bridge.stop());
    assert.equal(await open(port, { authorization: "Bearer " }), "http 401");
    const city = new MockCity({ url: `ws://127.0.0.1:${port}`, clock, log: quiet });
    await city.connect();
    cleanups.push(() => city.close());
    assert.ok(store.getSnapshot(CITY_ID));
  });
});
