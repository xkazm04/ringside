import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type { CallSession } from "../src/call/session.ts";
import type { CallSummary } from "../src/protocol/types.ts";
import { talk } from "../src/cli/talk.ts";

/** The parts of CallSession that talk uses; the opening line takes a while, like a streamed model turn. */
function slowSession(said: string[]) {
  let outcome = "";
  const session = {
    callId: "call_1",
    sheet: { name: "Mara" },
    open: async () => {
      await new Promise((r) => setTimeout(r, 50));
      return "Harbour office.";
    },
    say: async (line: string) => {
      said.push(line);
      return "Right.";
    },
    hangUp: async (o: string) => {
      outcome = o;
      return { intent_ids: [] } as unknown as CallSummary;
    },
  };
  return { session: session as unknown as CallSession, outcome: () => outcome };
}

test("talk: lines piped in while the character is still speaking are answered in order, then /hangup ends the call", { timeout: 5_000 }, async () => {
  const said: string[] = [];
  const { session, outcome } = slowSession(said);
  const input = new PassThrough();
  input.end("hold the shipment\n\nuntil Friday\n/hangup\nnever read\n");
  let written = "";
  await talk(session, { input, write: (t) => (written += t), log: () => {}, interactive: false });
  assert.deepEqual(said, ["hold the shipment", "until Friday"]);
  assert.equal(outcome(), "completed");
  assert.equal(written, "Mara: \nMara: \nMara: \n"); // the words stream through the session's onText; talk frames each exchange
});

test("talk: input that ends without /hangup ends the call as hung_up", { timeout: 5_000 }, async () => {
  const said: string[] = [];
  const { session, outcome } = slowSession(said);
  const input = new PassThrough();
  input.end("hello\n");
  await talk(session, { input, write: () => {}, log: () => {}, interactive: false });
  assert.deepEqual(said, ["hello"]);
  assert.equal(outcome(), "hung_up");
});

/** A session whose model turns throw `err` (open when `onOpen`, else every say after a good open). */
function failingSession(err: Error, onOpen: boolean, said: string[]) {
  let outcome = "";
  const session = {
    callId: "call_1",
    sheet: { name: "Mara" },
    open: async () => {
      if (onOpen) throw err;
      return "Harbour office.";
    },
    say: async (line: string) => {
      said.push(line);
      throw err;
    },
    hangUp: async (o: string) => {
      outcome = o;
      return { intent_ids: [] } as unknown as CallSummary;
    },
  };
  return { session: session as unknown as CallSession, outcome: () => outcome };
}

const withStatus = (status: number) => Object.assign(new Error(`boom ${status}`), { status });

for (const [status, mention] of [[401, "ANTHROPIC_API_KEY"], [403, "ANTHROPIC_API_KEY"], [404, "RINGSIDE_MODEL"], [400, "boom 400"]] as const) {
  test(`talk: a ${status} on open ends the call at once as hung_up and signals failure (hint names ${mention})`, { timeout: 5_000 }, async () => {
    const said: string[] = [];
    const { session, outcome } = failingSession(withStatus(status), true, said);
    const input = new PassThrough();
    input.end("hello\nagain\n");
    const logs: string[] = [];
    const result = await talk(session, { input, write: () => {}, log: (l) => logs.push(l), interactive: false });
    assert.equal(result.fatal, true);
    assert.deepEqual(said, []); // no line was consumed
    assert.equal(outcome(), "hung_up");
    assert.ok(logs.some((l) => l.includes(mention)), logs.join("\n"));
    assert.equal(logs.filter((l) => !l.includes("ended (hung_up)")).length, 1); // one hint line, then the usual hang-up line
  });
}

test("talk: a fatal error on a mid-call turn stops reading further lines", { timeout: 5_000 }, async () => {
  const said: string[] = [];
  const { session } = failingSession(withStatus(401), false, said);
  const input = new PassThrough();
  input.end("one\ntwo\nthree\n");
  const result = await talk(session, { input, write: () => {}, log: () => {}, interactive: false });
  assert.equal(result.fatal, true);
  assert.deepEqual(said, ["one"]);
});

for (const err of [withStatus(500), new Error("network down")]) {
  test(`talk: a turn failing with ${"status" in err ? "status 500" : "no status"} is logged and the call goes on to the next line`, { timeout: 5_000 }, async () => {
    const said: string[] = [];
    const { session, outcome } = failingSession(err, false, said);
    const input = new PassThrough();
    input.end("one\ntwo\n/hangup\n");
    const logs: string[] = [];
    const result = await talk(session, { input, write: () => {}, log: (l) => logs.push(l), interactive: false });
    assert.equal(result.fatal, false);
    assert.deepEqual(said, ["one", "two"]);
    assert.equal(outcome(), "completed");
    assert.equal(logs.filter((l) => l.includes("could not answer")).length, 2);
  });
}
