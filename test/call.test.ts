import { test } from "node:test";
import assert from "node:assert/strict";
import type { GameLink } from "../src/bridge/link.ts";
import { missPlan } from "../src/call/plans.ts";
import { buildSystemPrompt } from "../src/call/prompt.ts";
import { CallSession, type CallSessionOptions, MAX_TOOL_ROUNDS } from "../src/call/session.ts";
import { StoreLink } from "../src/call/store_link.ts";
import { fallbackSummary, parseSummary } from "../src/call/summary.ts";
import { NOTE_LIVE, NOTE_OFFLINE, fillerLine } from "../src/call/tools.ts";
import { FakeClock } from "../src/clock.ts";
import { ScriptedPerformer } from "../src/performer/scripted.ts";
import type { ToolCall } from "../src/performer/types.ts";
import type { CallSummary, CharacterSheet, Hello, Intent } from "../src/protocol/types.ts";
import { FakeSms } from "../src/rules/fakes.ts";
import { type CallPlan, defaultLedger } from "../src/rules/types.ts";
import { MemoryStore } from "../src/store/memory_store.ts";

const NOW = "2026-12-07T12:00:00.000Z";
const GAME = "port";

const HELLO: Hello = {
  game_id: GAME,
  protocol: 1,
  verbs: [
    { verb: "pay", args: { amount: "int" } },
    { verb: "warn", args: { who: "string" } },
  ],
  limits: { max_pay_amount: 500 },
};

const MARA: CharacterSheet = {
  id: "harbour_master",
  name: "Mara Quist",
  voice: "low, dry",
  language: "en",
  persona: "Harbour master of Saltmere.",
  wants: "The freighter docked quietly.",
  lies_about: "the extra crates",
  facts: [{ text: "The tulip freighter is due on day 4.", source: "game" }],
  memory: [{ at: "2026-12-01T10:00:00.000Z", note: "The player owes her a favour." }],
  promises: [{ at: "2026-12-01T10:00:00.000Z", by: "player", text: "Bring the papers by Friday." }],
};

function seeded(): { store: MemoryStore; clock: FakeClock } {
  const store = new MemoryStore();
  store.putSnapshot({
    game_id: GAME,
    hello: HELLO,
    sheets: { [MARA.id]: MARA },
    events: [
      { id: "e1", kind: "shipment_late", involved: [MARA.id], summary: "The freighter is stuck behind a storm.", rating: 0, urgency: 3 },
      { id: "e2", kind: "bill_due", involved: ["florist"], summary: "The florist's rent is due.", rating: 1, urgency: 2 },
    ],
    updated_at: NOW,
  });
  return { store, clock: new FakeClock(NOW) };
}

function intentCall(id: string, verb: string, args: Record<string, unknown>, excerpt = "pay them"): ToolCall {
  return { id, name: "request_intent", input: { verb, args, excerpt } };
}

function session(store: MemoryStore, clock: FakeClock, performer: ScriptedPerformer, extra: Partial<CallSessionOptions> = {}): CallSession {
  return new CallSession({
    store,
    link: new StoreLink(store, clock),
    performer,
    clock,
    gameId: GAME,
    characterId: MARA.id,
    direction: "inbound",
    summarize: async (input) => fallbackSummary(input),
    ...extra,
  });
}

const intentsIn = (store: MemoryStore) => store.listOutbox(GAME).filter((e) => e.type === "intent").map((e) => e.body as Intent);
const summariesIn = (store: MemoryStore) => store.listOutbox(GAME).filter((e) => e.type === "call_summary").map((e) => e.body as CallSummary);

test("call: a requested verb is queued with its precheck, and the confirm line comes only after the tool result", async () => {
  const { store, clock } = seeded();
  const order: string[] = [];
  const inner = new StoreLink(store, clock);
  const link: GameLink = {
    deliver: ((gameId: string, type: "intent" | "call_summary", body: Intent & CallSummary) => {
      order.push(`deliver:${type}`);
      return type === "intent" ? inner.deliver(gameId, type, body) : inner.deliver(gameId, type, body);
    }) as GameLink["deliver"],
    ask: (...a) => inner.ask(...a),
    isConnected: (g) => inner.isConnected(g),
  };
  const performer = new ScriptedPerformer([
    { text: "Harbour office." },
    { text: "Let me see what I can do.", toolCalls: [intentCall("t1", "pay", { amount: 200 }, "pay the customs man 200")] },
    { text: "If the money's there, Friday." },
  ]);
  const call = session(store, clock, performer, { link, onText: (c) => order.push(`text:${c}`) });
  assert.equal(await call.open(), "Harbour office.");
  const reply = await call.say("Pay the customs man 200 and keep him quiet.");
  assert.equal(reply, "Let me see what I can do. If the money's there, Friday.");

  const [intent, ...more] = intentsIn(store);
  assert.equal(more.length, 0);
  assert.deepEqual({ ...intent!, intent_id: "x" }, {
    intent_id: "x",
    call_id: call.callId,
    character_id: MARA.id,
    verb: "pay",
    args: { amount: 200 },
    excerpt: "pay the customs man 200",
    precheck: "pass",
  });
  const delivered = order.indexOf("deliver:intent");
  const confirm = order.indexOf("text:If the money's there, Friday.");
  assert.ok(delivered > order.indexOf("text:Let me see what I can do."));
  assert.ok(confirm > delivered, `confirm (${confirm}) must follow the delivery (${delivered}): ${order.join(" | ")}`);

  // The confirming turn was produced with the tool result already in the model's history.
  const last = performer.inputs[2]!.history.at(-1)!;
  assert.equal(last.role, "tool_results");
  const content = JSON.parse(last.role === "tool_results" ? last.results[0]!.content : "{}");
  assert.deepEqual(content, { status: "queued", precheck: "pass", note: NOTE_OFFLINE });
  // StoreLink records the intent for a late intent_result, like the bridge does.
  assert.equal(store.getSnapshot(GAME)!.sent_intents?.[0]?.intent_id, intent!.intent_id);
  assert.deepEqual(store.getTranscript(call.callId).map((l) => l.speaker), ["system", "character", "player", "character", "system", "character"]);
});

test("call: an int above max_<verb>_<arg> is queued with precheck fail", async () => {
  const { store, clock } = seeded();
  const performer = new ScriptedPerformer([{ text: "Yes?" }, { toolCalls: [intentCall("t1", "pay", { amount: 900 })] }, { text: "Not that kind of money." }]);
  const call = session(store, clock, performer);
  await call.open();
  await call.say("Pay 900.");
  assert.equal(intentsIn(store)[0]?.precheck, "fail");
  const result = performer.inputs[2]!.history.at(-1)!;
  assert.match(result.role === "tool_results" ? result.results[0]!.content : "", /"precheck":"fail"/);
});

test("call: an undeclared verb or a wrong argument is a tool error and is never delivered", async () => {
  const { store, clock } = seeded();
  const performer = new ScriptedPerformer([
    { text: "Yes?" },
    { toolCalls: [intentCall("t1", "burn", { what: "the docks" }), intentCall("t2", "pay", { amount: "lots" }), intentCall("t3", "pay", { amount: 5, tip: 1 })] },
    { text: "I can't do that." },
  ]);
  const call = session(store, clock, performer);
  await call.open();
  await call.say("Burn the docks.");
  assert.deepEqual(intentsIn(store), []);
  assert.equal(call.intents.length, 0);
  const results = performer.inputs[2]!.history.at(-1)!;
  assert.equal(results.role, "tool_results");
  if (results.role !== "tool_results") return;
  assert.deepEqual(results.results.map((r) => r.is_error), [true, true, true]);
  assert.match(results.results[0]!.content, /not declared/);
  assert.match(results.results[1]!.content, /must be int/);
  assert.match(results.results[2]!.content, /no argument "tip"/);
  // the request_intent schema itself only offers declared verbs
  const schema = call.tools.find((t) => t.name === "request_intent")!.input_schema as { properties: { verb: { enum: string[] } } };
  assert.deepEqual(schema.properties.verb.enum, ["pay", "warn"]);
});

test("call: an offline lookup speaks a filler first, then answers from the snapshot's limits and facts", async () => {
  const { store, clock } = seeded();
  const order: string[] = [];
  const performer = new ScriptedPerformer([
    { text: "Yes?" },
    { toolCalls: [{ id: "l1", name: "lookup", input: { question: "how much cash can I move?" } }] },
    { text: "Five hundred, tops." },
  ]);
  const call = session(store, clock, performer, { onText: (c) => order.push(c) });
  await call.open();
  await call.say("How much can you pay?");
  const filler = fillerLine("en", "how much cash can I move?");
  assert.ok(["Hang on, let me check.", "One second.", "Hold on a moment.", "Let me look."].includes(filler));
  assert.ok(order.indexOf(filler) >= 0 && order.indexOf(filler) < order.indexOf("Five hundred, tops."), order.join(" | "));
  const result = performer.inputs[2]!.history.at(-1)!;
  const body = JSON.parse(result.role === "tool_results" ? result.results[0]!.content : "{}");
  assert.equal(body.source, "snapshot");
  assert.match(body.answer, /max_pay_amount = 500/);
  assert.match(body.answer, /tulip freighter is due on day 4/);
  assert.equal(body.you_already_said, filler);
});

test("call: a live game answers the lookup (1.5 s budget) and intents note the live game", async () => {
  const { store, clock } = seeded();
  const inner = new StoreLink(store, clock);
  const asked: unknown[] = [];
  const live: GameLink = {
    deliver: inner.deliver.bind(inner) as GameLink["deliver"],
    ask: async (...a) => {
      asked.push(a);
      return "There is 120 in the till.";
    },
    isConnected: () => true,
  };
  const performer = new ScriptedPerformer([
    { text: "Yes?" },
    { toolCalls: [{ id: "l1", name: "lookup", input: { question: "cash?" } }, intentCall("t1", "warn", { who: "the florist" })] },
    { text: "If she listens, it's done." },
  ]);
  const call = session(store, clock, performer, { link: live });
  await call.open();
  await call.say("Warn the florist. And how much cash is there?");
  assert.deepEqual(asked, [[GAME, MARA.id, call.callId, "cash?", 1500]]);
  const results = performer.inputs[2]!.history.at(-1)!;
  if (results.role !== "tool_results") throw new Error("expected tool results");
  assert.equal(JSON.parse(results.results[0]!.content).answer, "There is 120 in the till.");
  assert.equal(JSON.parse(results.results[1]!.content).note, NOTE_LIVE);
});

test("call: hang-up delivers call_summary with the call's intent_ids and the model's notes", async () => {
  const { store, clock } = seeded();
  const performer = new ScriptedPerformer([
    { text: "Yes?" },
    { toolCalls: [intentCall("t1", "pay", { amount: 100 }), intentCall("t2", "warn", { who: "customs" })] },
    { text: "If the money's there, it's done." },
    { text: 'Notes: {"summary":"The player asked Mara to pay customs.","memory_notes":["The player wants customs paid."],"promises":[{"by":"character","text":"Pay customs if the money is there."},{"by":"nobody","text":"x"}]}' },
  ]);
  const call = new CallSession({ store, link: new StoreLink(store, clock), performer, clock, gameId: GAME, characterId: MARA.id, direction: "inbound" });
  await call.open();
  await call.say("Pay customs 100 and warn them.");
  const summary = await call.hangUp("completed");
  const ids = intentsIn(store).map((i) => i.intent_id);
  assert.equal(ids.length, 2);
  assert.deepEqual(summariesIn(store), [summary]);
  assert.deepEqual(summary, {
    call_id: call.callId,
    character_id: MARA.id,
    direction: "inbound",
    outcome: "completed",
    summary: "The player asked Mara to pay customs.",
    memory_notes: ["The player wants customs paid."],
    promises: [{ by: "character", text: "Pay customs if the money is there." }],
    intent_ids: ids,
  });
  // the summary call streams nothing and offers no tools
  assert.deepEqual(performer.inputs[3]!.tools, []);
  await assert.rejects(call.say("hello?"), /not open/);
});

test("call: hang-up falls back to deterministic notes when the summary call fails", async () => {
  const { store, clock } = seeded();
  const performer = new ScriptedPerformer([{ text: "Yes?" }]); // nothing left for the summary call
  const call = new CallSession({ store, link: new StoreLink(store, clock), performer, clock, gameId: GAME, characterId: MARA.id, direction: "inbound" });
  await call.open();
  const summary = await call.hangUp("hung_up");
  assert.equal(summary.outcome, "hung_up");
  assert.equal(summary.summary, "Phone call with Mara Quist: 1 line; nothing was requested.");
  assert.deepEqual(summary.intent_ids, []);
  assert.equal(parseSummary("no json here"), undefined);
});

test("call: an inbound call clears the after-miss silence; an answered plan is marked answered in plan and ledger", async () => {
  const { store, clock } = seeded();
  store.putLedger("default", { ...defaultLedger("default"), silenced_until_inbound: true, sms_after_miss_sent: true });
  await session(store, clock, new ScriptedPerformer([{ text: "Yes?" }])).open();
  assert.equal(store.getLedger("default")!.silenced_until_inbound, false);
  assert.equal(store.getLedger("default")!.sms_after_miss_sent, false);

  const plan: CallPlan = { plan_id: "p1", game_id: GAME, event_id: "e1", character_id: MARA.id, goal: "Tell the player about the storm.", created_at: NOW, status: "ringing" };
  store.putPlan(plan);
  const performer = new ScriptedPerformer([{ text: "It's Mara. About the freighter." }]);
  const call = session(store, clock, performer, { direction: "outbound", plan });
  await call.open();
  assert.equal(store.getPlan("p1")!.status, "answered");
  assert.deepEqual(store.getLedger("default")!.calls, [{ at: NOW, plan_id: "p1", answered: true }]);
  assert.match(performer.inputs[0]!.system, /Why you are calling: Tell the player about the storm\./);
});

test("call: missing twice sends exactly one SMS and tells the game both calls were missed", async () => {
  const { store, clock } = seeded();
  store.putLedger("default", { ...defaultLedger("default"), verified_numbers: ["+420600000001"] });
  for (const id of ["p1", "p2"]) {
    store.putPlan({ plan_id: id, game_id: GAME, event_id: id, character_id: MARA.id, goal: "g", created_at: NOW, status: "ringing" });
  }
  const sms = new FakeSms();
  const deps = { store, link: new StoreLink(store, clock), sms, clock, playerId: "default" };
  const first = await missPlan(deps, "p1");
  const second = await missPlan(deps, "p2");
  assert.equal(sms.sent.length, 1);
  assert.equal(sms.sent[0]!.number, "+420600000001");
  assert.match(sms.sent[0]!.text, /Mara Quist tried to call you/);
  assert.deepEqual([first.smsSent, second.smsSent], [true, false]);
  assert.deepEqual([store.getPlan("p1")!.status, store.getPlan("p2")!.status], ["missed", "missed"]);
  assert.deepEqual(summariesIn(store).map((s) => [s.outcome, s.direction, s.intent_ids.length]), [["missed", "outbound", 0], ["missed", "outbound", 0]]);
  assert.equal(store.getLedger("default")!.silenced_until_inbound, true);
  await assert.rejects(missPlan(deps, "p1"), /missed, not ringing/);
});

test("prompt: carries the sheet, the character's own gated events, memory, promises, verbs and the rules", () => {
  const { store } = seeded();
  const snap = store.getSnapshot(GAME)!;
  const prompt = buildSystemPrompt({ sheet: MARA, hello: snap.hello, events: snap.events, direction: "inbound", now: new Date(NOW) });
  for (const needle of [
    "Mara Quist",
    "Speak English",
    "The freighter docked quietly.",
    "the extra crates",
    "The tulip freighter is due on day 4.",
    "The freighter is stuck behind a storm.",
    "The player owes her a favour.",
    "The player promised: Bring the papers by Friday.",
    "pay(amount: int)",
    "People are careful on the phone",
    "Never agree to, confirm or promise a request before request_intent has returned",
    "If the money's there, Friday.",
    "nothing changes",
    "Never mention being an AI",
  ]) {
    assert.ok(prompt.includes(needle), `prompt lacks: ${needle}`);
  }
  assert.ok(!prompt.includes("florist's rent"), "an event the character is not involved in leaks into the prompt");
  assert.match(buildSystemPrompt({ sheet: { ...MARA, language: "cs" }, hello: HELLO, events: [], direction: "inbound", now: new Date(NOW) }), /Speak Czech/);
  assert.match(buildSystemPrompt({ sheet: { ...MARA, language: "Klingon" }, hello: HELLO, events: [], direction: "inbound", now: new Date(NOW) }), /Speak Klingon/);
});

test("prompt: shows the story's time when the game supplied it, and no line when it did not", () => {
  const withTime = buildSystemPrompt({ sheet: MARA, hello: { ...HELLO, now_game: "day 1" }, events: [], direction: "inbound", now: new Date(NOW) });
  assert.match(withTime, /^Now, in the story: day 1$/m);
  const without = buildSystemPrompt({ sheet: MARA, hello: HELLO, events: [], direction: "inbound", now: new Date(NOW) });
  assert.ok(!without.includes("Now, in the story"));
});

test("prompt: an event past its expires_at is dropped; an unexpired and a never-expiring one stay", () => {
  const ev = (id: string, expires_at?: string) => ({ id, kind: "k", involved: [MARA.id], summary: `news ${id}`, rating: 0 as const, urgency: 1, ...(expires_at ? { expires_at } : {}) });
  const events = [ev("old", "2026-12-07T11:00:00.000Z"), ev("exact", NOW), ev("fresh", "2026-12-09T00:00:00.000Z"), ev("forever")];
  const prompt = buildSystemPrompt({ sheet: MARA, hello: HELLO, events, direction: "inbound", now: new Date(NOW) });
  assert.ok(!prompt.includes("news old"));
  assert.ok(!prompt.includes("news exact"), "expiry at exactly now counts as expired");
  assert.ok(prompt.includes("news fresh") && prompt.includes("news forever"));
});

test("call: a model that keeps calling tools is cut off after MAX_TOOL_ROUNDS with error results", async () => {
  const { store, clock } = seeded();
  const looping = Array.from({ length: MAX_TOOL_ROUNDS + 1 }, (_, i) => ({ toolCalls: [{ id: `l${i}`, name: "lookup", input: { question: `q${i}` } }] }));
  const performer = new ScriptedPerformer([{ text: "Yes?" }, ...looping, { text: "never reached" }]);
  const call = session(store, clock, performer);
  await call.open();
  await call.say("Well?");
  assert.equal(performer.remaining, 1);
  const last = call.history.at(-1)!;
  assert.equal(last.role, "tool_results");
  assert.equal(last.role === "tool_results" && last.results[0]!.is_error, true);
});
