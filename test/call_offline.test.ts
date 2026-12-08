import { test } from "node:test";
import assert from "node:assert/strict";
import { BridgeServer } from "../src/bridge/server.ts";
import { CallSession } from "../src/call/session.ts";
import { StoreLink } from "../src/call/store_link.ts";
import { fallbackSummary } from "../src/call/summary.ts";
import { FakeClock } from "../src/clock.ts";
import { ScriptedPerformer } from "../src/performer/scripted.ts";
import { MemoryStore } from "../src/store/memory_store.ts";
import { CITY_ID, MockCity } from "../examples/mock-city/city.ts";

async function waitFor(what: string, cond: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("call offline: a CLI call while the game is closed reaches it at its next hello, and the result reaches the character", async () => {
  const clock = new FakeClock("2026-12-07T12:00:00.000Z");
  const store = new MemoryStore();
  const bridge = new BridgeServer({ store, port: 0, clock, log: () => {} });
  const { port } = await bridge.start();
  const city = new MockCity({ url: `ws://127.0.0.1:${port}`, clock, log: () => {} });
  try {
    await city.connect();
    await waitFor("both sheets", () => Object.keys(store.getSnapshot(CITY_ID)?.sheets ?? {}).length === 2);
    await city.close();
    await waitFor("the game to go offline", () => !bridge.isConnected(CITY_ID));

    // The CLI's path: StoreLink writes the outbox; no live socket.
    const performer = new ScriptedPerformer([
      { text: "Harbour." },
      { toolCalls: [{ id: "t1", name: "request_intent", input: { verb: "pay", args: { amount: 120 }, excerpt: "pay the pilot 120" } }] },
      { text: "If the money's there, the pilot gets it." },
    ]);
    const call = new CallSession({
      store, link: new StoreLink(store, clock), performer, clock, gameId: CITY_ID, characterId: "harbour_master", direction: "inbound",
      summarize: async (input) => fallbackSummary(input),
    });
    await call.open();
    await call.say("Pay the pilot 120.");
    await call.hangUp("completed");
    assert.equal(store.listOutbox(CITY_ID).length, 2);

    const back = new MockCity({ url: `ws://127.0.0.1:${port}`, clock, log: () => {} });
    await back.connect();
    try {
      await waitFor("the outbox to be acked", () => store.listOutbox(CITY_ID).length === 0);
      await waitFor("the result fact", () => (store.getSnapshot(CITY_ID)!.result_facts?.harbour_master ?? []).some((f) => f.source === "intent_result"));
      const facts = (store.getSnapshot(CITY_ID)!.result_facts?.harbour_master ?? []).map((f) => f.text);
      assert.ok(facts.includes("Result of pay: accepted - paid 120"), facts.join(" | "));
      assert.equal(back.cash, 180);
    } finally {
      await back.close();
    }
  } finally {
    await city.close();
    await bridge.stop();
  }
});
