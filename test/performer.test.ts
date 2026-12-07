import { test } from "node:test";
import assert from "node:assert/strict";
import type { MessageCreateParamsStreaming, RawMessageStreamEvent } from "@anthropic-ai/sdk/resources/messages";
import { AnthropicPerformer, DEFAULT_EFFORT, DEFAULT_MAX_TOKENS, DEFAULT_MODEL, type MessagesClient, MissingApiKeyError, toMessages } from "../src/performer/anthropic.ts";
import { ScriptedPerformer } from "../src/performer/scripted.ts";
import type { Turn } from "../src/performer/types.ts";

function fakeClient(events: unknown[]): MessagesClient & { params: MessageCreateParamsStreaming[] } {
  const params: MessageCreateParamsStreaming[] = [];
  return {
    params,
    messages: {
      async create(p: MessageCreateParamsStreaming) {
        params.push(structuredClone(p));
        return (async function* () {
          for (const e of events) yield e as RawMessageStreamEvent;
        })();
      },
    },
  };
}

const STREAM = [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "m", stop_reason: null, stop_sequence: null, usage: {} } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: null } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hang on, " } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "I'll ask." } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "request_intent", input: {} } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"verb":"pay","ar' } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'gs":{"amount":200},"excerpt":"pay 200"}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 20 } },
  { type: "message_stop" },
];

test("anthropic: maps a streamed turn (text deltas + one tool_use) onto text, chunks and toolCalls", async () => {
  const client = fakeClient(STREAM);
  const performer = new AnthropicPerformer({ client });
  const chunks: string[] = [];
  const tools = [{ name: "request_intent", description: "d", input_schema: { type: "object", properties: {} } }];
  const out = await performer.turn({ system: "be Mara", history: [{ role: "user", text: "pay them" }], tools }, (c) => chunks.push(c));
  assert.deepEqual(chunks, ["Hang on, ", "I'll ask."]);
  assert.equal(out.text, "Hang on, I'll ask.");
  assert.deepEqual(out.toolCalls, [{ id: "toolu_1", name: "request_intent", input: { verb: "pay", args: { amount: 200 }, excerpt: "pay 200" } }]);
  const p = client.params[0]!;
  assert.equal(p.model, DEFAULT_MODEL);
  assert.equal(p.max_tokens, DEFAULT_MAX_TOKENS);
  assert.equal(p.stream, true);
  assert.equal(p.system, "be Mara");
  assert.deepEqual(p.messages, [{ role: "user", content: [{ type: "text", text: "pay them" }] }]);
  assert.deepEqual(p.tools, [{ name: "request_intent", description: "d", input_schema: { type: "object", properties: {} } }]);
});

test("anthropic: a tool_use with unparseable input becomes {} and no tools means no tools param", async () => {
  const client = fakeClient([
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "lookup", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{not json" } },
    { type: "content_block_stop", index: 0 },
  ]);
  const out = await new AnthropicPerformer({ client, model: "m2" }).turn({ system: "s", history: [{ role: "user", text: "x" }], tools: [] }, () => {});
  assert.deepEqual(out, { text: "", toolCalls: [{ id: "t", name: "lookup", input: {} }] });
  assert.equal(client.params[0]!.model, "m2");
  assert.equal("tools" in client.params[0]!, false);
});

test("anthropic: history maps tool_use/tool_result pairs and merges consecutive user turns", () => {
  const history: Turn[] = [
    { role: "user", text: "(cue)" },
    { role: "assistant", text: "Harbour office." },
    { role: "user", text: "pay 200" },
    { role: "assistant", text: "", toolCalls: [{ id: "t1", name: "request_intent", input: { verb: "pay" } }] },
    { role: "tool_results", results: [{ id: "t1", content: "refused", is_error: true }] },
    { role: "assistant", text: "" },
    { role: "user", text: "well?" },
  ];
  assert.deepEqual(toMessages(history), [
    { role: "user", content: [{ type: "text", text: "(cue)" }] },
    { role: "assistant", content: [{ type: "text", text: "Harbour office." }] },
    { role: "user", content: [{ type: "text", text: "pay 200" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "request_intent", input: { verb: "pay" } }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "t1", content: "refused", is_error: true },
        { type: "text", text: "well?" },
      ],
    },
  ]);
});

test("anthropic: every request sends low effort; thinking blocks come back as replay and lead the next request's turn", async () => {
  const client = fakeClient([
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "They want a delay." } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_1" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque" } },
    { type: "content_block_stop", index: 1 },
    ...STREAM.slice(1).map((e) => ("index" in e ? { ...e, index: (e.index as number) + 2 } : e)),
  ]);
  const performer = new AnthropicPerformer({ client });
  const out = await performer.turn({ system: "s", history: [{ role: "user", text: "hold it till Friday" }], tools: [] }, () => {});
  assert.equal(out.text, "Hang on, I'll ask.");
  assert.equal(out.toolCalls[0]?.name, "request_intent");
  assert.deepEqual(out.replay, [
    { type: "thinking", thinking: "They want a delay.", signature: "sig_1" },
    { type: "redacted_thinking", data: "opaque" },
  ]);
  assert.deepEqual((client.params[0] as { output_config?: unknown }).output_config, { effort: DEFAULT_EFFORT });
  const history: Turn[] = [
    { role: "user", text: "hold it till Friday" },
    { role: "assistant", text: out.text, toolCalls: out.toolCalls, replay: out.replay ?? [] },
    { role: "tool_results", results: [{ id: "toolu_1", content: "precheck: pass" }] },
  ];
  const assistant = toMessages(history)[1];
  assert.deepEqual(
    (assistant?.content as { type: string }[]).map((b) => b.type),
    ["thinking", "redacted_thinking", "text", "tool_use"],
  );
  // A plain text turn has no replay key at all; an empty turn drops whole, thinking included.
  const plain = await new AnthropicPerformer({ client: fakeClient(STREAM.slice(0, 5)) }).turn({ system: "s", history: [], tools: [] }, () => {});
  assert.equal("replay" in plain, false);
  assert.equal(toMessages([{ role: "user", text: "hi" }, { role: "assistant", text: "", replay: [{ type: "thinking", thinking: "", signature: "s" }] }]).length, 1);
});

test("anthropic: no ANTHROPIC_API_KEY -> MissingApiKeyError; RINGSIDE_MODEL picks the model", async () => {
  await assert.rejects(AnthropicPerformer.fromEnv({}), MissingApiKeyError);
  await assert.rejects(AnthropicPerformer.fromEnv({ ANTHROPIC_API_KEY: "" }), (err: Error) => err instanceof MissingApiKeyError && /ANTHROPIC_API_KEY/.test(err.message));
  assert.equal((await AnthropicPerformer.fromEnv({ ANTHROPIC_API_KEY: "sk-test" })).model, DEFAULT_MODEL);
  assert.equal((await AnthropicPerformer.fromEnv({ ANTHROPIC_API_KEY: "sk-test", RINGSIDE_MODEL: "claude-x" })).model, "claude-x");
});

test("scripted: plays turns in order, streams their text, records inputs, throws when empty", async () => {
  const p = new ScriptedPerformer([{ text: "one" }, { toolCalls: [{ id: "a", name: "lookup", input: { question: "q" } }] }]);
  const chunks: string[] = [];
  const input = { system: "s", history: [], tools: [] };
  assert.deepEqual(await p.turn(input, (c) => chunks.push(c)), { text: "one", toolCalls: [] });
  assert.deepEqual((await p.turn(input, (c) => chunks.push(c))).toolCalls, [{ id: "a", name: "lookup", input: { question: "q" } }]);
  assert.deepEqual(chunks, ["one"]);
  assert.equal(p.inputs.length, 2);
  await assert.rejects(p.turn(input, () => {}), /no scripted turn/);
});
