import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { precheck } from "../../src/bridge/precheck.ts";
import { BridgeServer } from "../../src/bridge/server.ts";
import { FakeClock } from "../../src/clock.ts";
import type { Envelope, Intent, WorldEvent } from "../../src/protocol/types.ts";
import { MemoryStore } from "../../src/store/memory_store.ts";
import { CITY_ID, MockCity, runCity } from "./city.ts";

const clock = new FakeClock("2026-12-07T10:00:00.000Z");
const quiet = () => {};
const gate = (e: WorldEvent): WorldEvent | undefined =>
  e.rating <= 1 ? e : e.rating === 2 ? { ...e, summary: e.oblique ?? "that business we talked about" } : undefined;

async function waitFor(what: string, cond: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("mock city end to end", () => {
  const store = new MemoryStore();
  const bridge = new BridgeServer({ store, port: 0, clock, gate, log: quiet });
  let city: MockCity;

  before(async () => {
    const { port } = await bridge.start();
    city = new MockCity({ url: `ws://127.0.0.1:${port}`, clock, log: quiet });
    await city.connect();
    await waitFor("sheets", () => Object.keys(store.getSnapshot(CITY_ID)?.sheets ?? {}).length === 2);
  });
  after(async () => {
    await city.close();
    await bridge.stop();
  });

  it("a delivered delay_delivery is decided by the city, is kept as a fact for the character, and is acked", async () => {
    const snapshot = store.getSnapshot(CITY_ID)!;
    const args = { days: 3 };
    const intent: Intent = {
      intent_id: "int-1", call_id: "call-1", character_id: "harbour_master", verb: "delay_delivery", args,
      excerpt: "Fine, hold the freighter three days.", precheck: precheck(snapshot.hello, "delay_delivery", args),
    };
    assert.equal(intent.precheck, "pass");
    bridge.deliver(CITY_ID, "intent", intent);

    await waitFor("result fact", () => (store.getSnapshot(CITY_ID)?.result_facts?.harbour_master?.length ?? 0) > 1);
    await waitFor("ack", () => store.listOutbox(CITY_ID).length === 0);
    assert.equal(city.shipment_day, 7);
    assert.deepEqual(store.getSnapshot(CITY_ID)?.result_facts?.harbour_master, [
      { text: "The tulip shipment now arrives on day 7.", source: "mock-city" },
      { text: "Result of delay_delivery: accepted - shipment moved by 3 days", source: "intent_result" },
    ]);
  });

  it("the city rejects a payment above its cash and the character learns why", async () => {
    bridge.deliver(CITY_ID, "intent", {
      intent_id: "int-2", call_id: "call-2", character_id: "florist", verb: "pay", args: { amount: 450 }, excerpt: "I'll pay it all.", precheck: "pass",
    });
    await waitFor("rejected", () => store.getSnapshot(CITY_ID)?.result_facts?.florist?.some((f) => f.text.startsWith("Result of pay")) === true);
    await waitFor("ack", () => store.listOutbox(CITY_ID).length === 0);
    assert.equal(city.cash, 300);
    assert.equal(store.getSnapshot(CITY_ID)?.result_facts?.florist?.at(-1)?.text, "Result of pay: rejected - only 300 in the till");
  });

  it("answers queries and its scripted events pass through the gate", async () => {
    assert.equal(await bridge.ask(CITY_ID, "harbour_master", "call-3", "When does the shipment arrive?"), "The tulip shipment arrives on day 7.");
    const heard: string[] = [];
    const off = bridge.onEvent((e) => heard.push(e.summary));
    for (let i = 0; i < 4; i++) city.sendNextEvent();
    await waitFor("gated events", () => store.getSnapshot(CITY_ID)?.events.length === 3);
    off();
    assert.deepEqual(heard, [
      "The tulip freighter is stuck behind a storm front.",
      "The florist's rent is due on Friday.",
      "the crates nobody ordered",
    ]);
  });
});

describe("mock city reconnect", () => {
  it("reconnects by itself after the bridge goes away, keeps its cash, and applies a resent envelope once", async () => {
    const store = new MemoryStore();
    const first = new BridgeServer({ store, port: 0, clock, gate, log: quiet });
    const { port } = await first.start();
    const city = new MockCity({ url: `ws://127.0.0.1:${port}`, clock, log: quiet });
    const abort = new AbortController();
    const running = runCity(city, { retryMs: 20, signal: abort.signal }, quiet);
    const hellos = () => city.received.filter((e) => e.type === "welcome").length;
    let second: BridgeServer | undefined;
    try {
      await waitFor("first welcome", () => hellos() === 1);
      await waitFor("sheets", () => Object.keys(store.getSnapshot(CITY_ID)?.sheets ?? {}).length === 2);

      first.deliver(CITY_ID, "intent", {
        intent_id: "int-r", call_id: "call-r", character_id: "florist", verb: "pay", args: { amount: 50 }, excerpt: "Here is fifty.", precheck: "pass",
      });
      await waitFor("payment", () => city.cash === 250);
      await waitFor("ack", () => store.listOutbox(CITY_ID).length === 0);
      const intentEnv = city.received.find((e) => e.type === "intent")!;

      await first.stop();
      await city.closed();
      // The bridge comes back on the same port with the same store, and still holds the intent as unacked.
      store.enqueueOutbox(CITY_ID, intentEnv as Envelope<"intent">);
      second = new BridgeServer({ store, port, clock, gate, log: quiet });
      await second.start();

      await waitFor("second welcome", () => hellos() === 2);
      await waitFor("resent intent acked", () => store.listOutbox(CITY_ID).length === 0);
      assert.equal(city.cash, 250); // same city, same till; the resent pay was not applied again
      assert.equal(city.received.filter((e) => e.id === intentEnv.id).length, 2);
    } finally {
      abort.abort();
      await running;
      await first.stop();
      await second?.stop();
    }
  });
});
