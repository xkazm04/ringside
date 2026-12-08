import { test } from "node:test";
import assert from "node:assert/strict";
import { CallSession } from "../src/call/session.ts";
import { StoreLink } from "../src/call/store_link.ts";
import { FakeClock } from "../src/clock.ts";
import { ScriptedPerformer } from "../src/performer/scripted.ts";
import type { CharacterSheet, Hello } from "../src/protocol/types.ts";
import { MemoryStore } from "../src/store/memory_store.ts";
import { RECALL_CAP } from "../src/store/types.ts";
import type { SummaryParts } from "../src/call/summary.ts";

const NOW = "2026-12-07T12:00:00.000Z";
const GAME = "port";
const HELLO: Hello = { game_id: GAME, protocol: 1, verbs: [{ verb: "pay", args: { amount: "int" } }], limits: {} };
const MARA: CharacterSheet = {
  id: "harbour_master",
  name: "Mara Quist",
  voice: "low, dry",
  language: "en",
  persona: "Harbour master of Saltmere.",
  wants: "The freighter docked quietly.",
  facts: [{ text: "The freighter is due on day 4.", source: "game" }],
  memory: [],
  promises: [],
};

function seeded(): { store: MemoryStore; clock: FakeClock } {
  const store = new MemoryStore();
  store.putSnapshot({ game_id: GAME, hello: HELLO, sheets: { [MARA.id]: MARA }, events: [], updated_at: NOW });
  return { store, clock: new FakeClock(NOW) };
}

function call(store: MemoryStore, clock: FakeClock, parts?: SummaryParts): CallSession {
  return new CallSession({
    store,
    link: new StoreLink(store, clock),
    performer: new ScriptedPerformer([{ text: "Yes?" }]),
    clock,
    gameId: GAME,
    characterId: MARA.id,
    direction: "inbound",
    summarize: async () => parts ?? { summary: "s", memory_notes: [], promises: [] },
  });
}

async function holdCall(store: MemoryStore, clock: FakeClock, parts: SummaryParts): Promise<void> {
  const c = call(store, clock, parts);
  await c.open();
  await c.hangUp("completed");
}

const PARTS: SummaryParts = {
  summary: "They talked.",
  memory_notes: ["The player was short with her about the crates."],
  promises: [{ by: "player", text: "Bring the papers by Friday." }],
};

test("recall: the next call knows the last call's notes and promises with no sheet resend", async () => {
  const { store, clock } = seeded();
  await holdCall(store, clock, PARTS);
  const next = call(store, clock);
  assert.match(next.systemPrompt, /What you remember from earlier calls:\n- 2026-12-07: The player was short with her about the crates\./);
  assert.match(next.systemPrompt, /The player promised: Bring the papers by Friday\./);
  assert.deepEqual(store.getSnapshot(GAME)!.sheets[MARA.id], MARA, "the sheet is left untouched");
});

test("recall: a note the game later echoes into the sheet is shown once", async () => {
  const { store, clock } = seeded();
  await holdCall(store, clock, PARTS);
  const snap = store.getSnapshot(GAME)!;
  snap.sheets[MARA.id] = {
    ...MARA,
    memory: [{ at: "2026-12-07T12:30:00.000Z", note: PARTS.memory_notes[0]! }],
    promises: [{ at: "2026-12-07T12:30:00.000Z", by: "player", text: "Bring the papers by Friday." }],
  };
  store.putSnapshot(snap);
  const prompt = call(store, clock).systemPrompt;
  assert.equal(prompt.split(PARTS.memory_notes[0]!).length - 1, 1);
  assert.equal(prompt.split("Bring the papers by Friday.").length - 1, 1);
});

test("recall: result_facts reach 'What you know' and survive a sheet replacement", () => {
  const { store, clock } = seeded();
  const snap = store.getSnapshot(GAME)!;
  snap.result_facts = { [MARA.id]: [{ text: "The payment went through.", source: "game" }, { text: "The freighter is due on day 4.", source: "game" }], other: [{ text: "Not hers.", source: "game" }] };
  store.putSnapshot(snap);
  const before = call(store, clock).systemPrompt;
  assert.match(before, /What you know:\n- The freighter is due on day 4\.\n- The payment went through\./);
  assert.ok(!before.includes("Not hers."));
  assert.equal(before.split("The freighter is due on day 4.").length - 1, 1, "duplicate fact shown once");
  const replaced = store.getSnapshot(GAME)!;
  replaced.sheets[MARA.id] = { ...MARA, facts: [] };
  store.putSnapshot(replaced);
  assert.match(call(store, clock).systemPrompt, /The payment went through\./);
});

test("recall: only the most recent notes and promises are kept", async () => {
  const { store, clock } = seeded();
  for (let i = 0; i < RECALL_CAP + 5; i++) {
    await holdCall(store, clock, { summary: "s", memory_notes: [`note ${i}`], promises: [{ by: "character", text: `promise ${i}` }] });
  }
  const recall = store.getRecall(GAME, MARA.id)!;
  assert.equal(recall.notes.length, RECALL_CAP);
  assert.equal(recall.promises.length, RECALL_CAP);
  assert.equal(recall.notes[0]!.note, "note 5");
  assert.equal(recall.notes.at(-1)!.note, `note ${RECALL_CAP + 4}`);
  const prompt = call(store, clock).systemPrompt;
  assert.ok(!prompt.includes("note 4:") && !prompt.includes("note 4\n") && prompt.includes(`note ${RECALL_CAP + 4}`));
});
