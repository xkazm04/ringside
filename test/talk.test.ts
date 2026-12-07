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
