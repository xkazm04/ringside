import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { FakeClock } from "../src/clock.ts";
import { makeEnvelope } from "../src/protocol/envelope.ts";
import type { Intent } from "../src/protocol/types.ts";
import { defaultLedger, type CallPlan } from "../src/rules/types.ts";
import { FileStore, encodeId, ringsideHome } from "../src/store/file_store.ts";
import type { GameSnapshot } from "../src/store/types.ts";

const roots: string[] = [];
function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "ringside-store-"));
  roots.push(root);
  return root;
}
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const clock = new FakeClock("2026-12-07T10:00:00.000Z");
const snapshot: GameSnapshot = {
  game_id: "Mock City",
  hello: { game_id: "Mock City", protocol: 1, verbs: [{ verb: "pay", args: { amount: "int" } }], limits: {} },
  sheets: { c: { id: "c", name: "C", voice: "v", language: "en", persona: "p", wants: "w", facts: [], memory: [], promises: [] } },
  events: [{ id: "e1", kind: "k", involved: ["c"], summary: "s", rating: 0, urgency: 1 }],
  updated_at: "2026-12-07T10:00:00.000Z",
};
const intent: Intent = { intent_id: "i1", call_id: "call", character_id: "c", verb: "pay", args: { amount: 1 }, excerpt: "", precheck: "pass" };
function plan(id: string, created_at: string): CallPlan {
  return { plan_id: id, game_id: "g", event_id: "e1", character_id: "c", goal: "x", created_at, status: "planned" };
}

describe("FileStore", () => {
  it("defaults to RINGSIDE_HOME, else <cwd>/.ringside-data", () => {
    assert.equal(ringsideHome({ RINGSIDE_HOME: "/data/r" }, "/cwd"), "/data/r");
    assert.equal(ringsideHome({}, "/cwd"), join("/cwd", ".ringside-data"));
    assert.equal(ringsideHome({ RINGSIDE_HOME: "" }, "/cwd"), join("/cwd", ".ringside-data"));
  });

  it("round-trips every record kind and a new instance on the same root reads it all back", () => {
    const root = freshRoot();
    const a = new FileStore(root);
    a.putSnapshot(snapshot);
    const e1 = makeEnvelope("intent", intent, clock);
    const e2 = makeEnvelope("intent", { ...intent, intent_id: "i2" }, clock);
    a.enqueueOutbox("Mock City", e1);
    a.enqueueOutbox("Mock City", e2);
    a.enqueueOutbox("Mock City", e1); // a duplicate id is never enqueued twice
    a.putLedger("p1", defaultLedger("p1"));
    a.putPlan(plan("b", "2026-12-07T10:00:00.000Z"));
    a.putPlan(plan("a", "2026-12-07T11:00:00.000Z"));
    a.appendTranscript("call", { at: "2026-12-07T10:00:00.000Z", speaker: "player", text: "hi" });
    a.appendTranscript("call", { at: "2026-12-07T10:00:01.000Z", speaker: "character", text: "hello" });

    const b = new FileStore(root);
    assert.deepEqual(b.getSnapshot("Mock City"), snapshot);
    assert.deepEqual(b.listGames(), ["Mock City"]);
    assert.deepEqual(b.listOutbox("Mock City").map((e) => e.id), [e1.id, e2.id]);
    b.ackOutbox("Mock City", [e1.id, "unknown"]);
    assert.deepEqual(new FileStore(root).listOutbox("Mock City").map((e) => e.id), [e2.id]);
    assert.deepEqual(b.getLedger("p1"), defaultLedger("p1"));
    assert.deepEqual(b.listPlans().map((p) => p.plan_id), ["b", "a"]); // by created_at
    assert.equal(b.getPlan("a")?.created_at, "2026-12-07T11:00:00.000Z");
    assert.deepEqual(b.getTranscript("call").map((l) => l.text), ["hi", "hello"]);
  });

  it("returns undefined or empty for what was never written", () => {
    const s = new FileStore(freshRoot());
    assert.equal(s.getSnapshot("nope"), undefined);
    assert.deepEqual(s.listOutbox("nope"), []);
    assert.equal(s.getLedger("nope"), undefined);
    assert.equal(s.getPlan("nope"), undefined);
    assert.deepEqual(s.listPlans(), []);
    assert.deepEqual(s.getTranscript("nope"), []);
    assert.deepEqual(s.listGames(), []);
  });

  it("writes atomically: overwrites leave one JSON file and no temp files behind", () => {
    const root = freshRoot();
    const s = new FileStore(root);
    for (let i = 0; i < 5; i++) s.putSnapshot({ ...snapshot, updated_at: `2026-12-07T10:00:0${i}.000Z` });
    assert.deepEqual(readdirSync(join(root, "snapshots")), [`${encodeId("Mock City")}.json`]);
    assert.equal(s.getSnapshot("Mock City")?.updated_at, "2026-12-07T10:00:04.000Z");
  });

  it("returns copies: mutating a read value does not change the stored one", () => {
    const s = new FileStore(freshRoot());
    s.putSnapshot(snapshot);
    const read = s.getSnapshot("Mock City")!;
    read.events.length = 0;
    assert.equal(s.getSnapshot("Mock City")?.events.length, 1);
  });

  it("keeps ids that differ only by case, path characters or device names apart", () => {
    const s = new FileStore(freshRoot());
    const ids = ["game", "Game", "../escape", "a/b", "con", "CON", "ŽluťoučkÝ kůň", "a.json"];
    for (const id of ids) s.putSnapshot({ ...snapshot, game_id: id });
    assert.deepEqual([...s.listGames()].sort(), [...ids].sort());
    for (const id of ids) assert.equal(s.getSnapshot(id)?.game_id, id);
    assert.match(encodeId("Game"), /^[a-z0-9_%-]+$/);
    assert.notEqual(encodeId("con"), "con");
    assert.throws(() => encodeId(""));
  });

  it("keeps a recall record per game and character; a second instance on the same root sees it", () => {
    const root = freshRoot();
    const a = new FileStore(root);
    assert.equal(a.getRecall("Mock City", "c"), undefined);
    const recall = { notes: [{ at: "2026-12-07T10:00:00.000Z", note: "n" }], promises: [{ at: "2026-12-07T10:00:00.000Z", by: "player" as const, text: "t" }] };
    a.putRecall("Mock City", "c", recall);
    assert.deepEqual(new FileStore(root).getRecall("Mock City", "c"), recall);
    assert.equal(a.getRecall("Mock City", "d"), undefined);
    assert.equal(a.getRecall("mock city", "c"), undefined);
    assert.ok(!existsSync(join(root, "recall", "..", "escape.json")));
  });

  it("recall ids with odd characters, and pairs that would collide if joined naively, stay apart", () => {
    const s = new FileStore(freshRoot());
    const pairs: [string, string][] = [["../escape", "a/b"], ["con", "CON"], ["ŽluťoučkÝ kůň", "a.json"], ["a~b", "c"], ["a", "b~c"], ["a b", "c"], ["a", "b c"]];
    pairs.forEach(([g, c], i) => s.putRecall(g, c, { notes: [{ at: "x", note: `n${i}` }], promises: [] }));
    pairs.forEach(([g, c], i) => assert.equal(s.getRecall(g, c)?.notes[0]?.note, `n${i}`));
  });
});
