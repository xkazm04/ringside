import type {
  ContentBlockParam,
  MessageCreateParamsStreaming,
  MessageParam,
  RawMessageStreamEvent,
  RedactedThinkingBlockParam,
  ThinkingBlockParam,
  ToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/messages";
import type { Performer, PerformerInput, PerformerOutput, ToolCall, Turn } from "./types.ts";

export const DEFAULT_MODEL = "claude-haiku-5-5";
/** Thinking counts toward max_tokens; spoken replies stay short because the prompt says so, not because of this cap. */
export const DEFAULT_MAX_TOKENS = 1024;
/**
 * A phone turn has about a second to start: low effort keeps adaptive thinking short or skips it.
 * (Haiku 5.5 defaults to medium; low measured about 0.6 s to the first word on a live call turn.)
 */
export const DEFAULT_EFFORT = "low";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** `output_config` is not in the pinned SDK's types yet; the API reads it from the request body. */
type StreamParams = MessageCreateParamsStreaming & { output_config?: { effort: Effort } };

type ReplayBlock = ThinkingBlockParam | RedactedThinkingBlockParam;

/** Thrown when no ANTHROPIC_API_KEY is set; the CLI turns it into one stderr line and exit code 2. */
export class MissingApiKeyError extends Error {
  readonly code = "missing_api_key";
  constructor() {
    super("ANTHROPIC_API_KEY is not set: a live call needs a model key (tests never do)");
    this.name = "MissingApiKeyError";
  }
}

/** The one SDK method the adapter uses; a test injects a fake that yields canned stream events. */
export interface MessagesClient {
  messages: {
    create(params: StreamParams): PromiseLike<AsyncIterable<RawMessageStreamEvent>>;
  };
}

export interface AnthropicPerformerOptions {
  client: MessagesClient;
  model?: string;
  maxTokens?: number;
  effort?: Effort;
}

/** Streams one model turn through the Messages API: text deltas go to onText, tool_use blocks are collected. */
export class AnthropicPerformer implements Performer {
  readonly model: string;
  readonly #client: MessagesClient;
  readonly #maxTokens: number;
  readonly #effort: Effort;

  constructor(options: AnthropicPerformerOptions) {
    this.#client = options.client;
    this.model = options.model ?? DEFAULT_MODEL;
    this.#maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.#effort = options.effort ?? DEFAULT_EFFORT;
  }

  /** Builds the real SDK client from ANTHROPIC_API_KEY (else MissingApiKeyError) and RINGSIDE_MODEL. */
  static async fromEnv(env: NodeJS.ProcessEnv = process.env): Promise<AnthropicPerformer> {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (apiKey === undefined || apiKey === "") throw new MissingApiKeyError();
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const model = env.RINGSIDE_MODEL;
    return new AnthropicPerformer({
      client: new Anthropic({ apiKey }) as unknown as MessagesClient,
      ...(model !== undefined && model !== "" ? { model } : {}),
    });
  }

  async turn(input: PerformerInput, onText: (chunk: string) => void): Promise<PerformerOutput> {
    const params: StreamParams = {
      model: this.model,
      max_tokens: this.#maxTokens,
      system: input.system,
      messages: toMessages(input.history),
      stream: true,
      output_config: { effort: this.#effort },
    };
    if (input.tools.length > 0) {
      params.tools = input.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema as { type: "object" } }));
    }
    const stream = await this.#client.messages.create(params);
    let text = "";
    const tools = new Map<number, { id: string; name: string; json: string }>();
    const toolCalls: ToolCall[] = [];
    // Thinking blocks go back unchanged on the next request (with tool results the API requires them).
    const thinking = new Map<number, ReplayBlock>();
    const replay: ReplayBlock[] = [];
    for await (const event of stream) {
      if (event.type === "content_block_start") {
        const block = event.content_block;
        if (block.type === "tool_use") tools.set(event.index, { id: block.id, name: block.name, json: "" });
        else if (block.type === "thinking") thinking.set(event.index, { type: "thinking", thinking: block.thinking, signature: block.signature });
        else if (block.type === "redacted_thinking") thinking.set(event.index, { type: "redacted_thinking", data: block.data });
      } else if (event.type === "content_block_delta") {
        const delta = event.delta;
        if (delta.type === "text_delta") {
          text += delta.text;
          onText(delta.text);
        } else if (delta.type === "input_json_delta") {
          const tool = tools.get(event.index);
          if (tool !== undefined) tool.json += delta.partial_json;
        } else if (delta.type === "thinking_delta" || delta.type === "signature_delta") {
          const block = thinking.get(event.index);
          if (block?.type !== "thinking") continue;
          if (delta.type === "thinking_delta") block.thinking += delta.thinking;
          else block.signature = delta.signature;
        }
      } else if (event.type === "content_block_stop") {
        const block = thinking.get(event.index);
        if (block !== undefined) {
          thinking.delete(event.index);
          replay.push(block);
          continue;
        }
        const tool = tools.get(event.index);
        if (tool === undefined) continue;
        tools.delete(event.index);
        toolCalls.push({ id: tool.id, name: tool.name, input: parseInput(tool.json) });
      }
    }
    return replay.length > 0 ? { text, toolCalls, replay } : { text, toolCalls };
  }
}

/** A tool input that is empty or not a JSON object becomes {}; the call layer then rejects it as invalid. */
function parseInput(json: string): Record<string, unknown> {
  if (json.trim() === "") return {};
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Maps the history onto alternating Messages API turns. Tool results become a user message of tool_result
 * blocks; consecutive same-role turns merge (tool results stay first, as the API requires); empty turns drop.
 * An assistant turn's `replay` blocks (thinking) come first in its content, exactly as the model produced them.
 */
export function toMessages(history: Turn[]): MessageParam[] {
  const out: { role: "user" | "assistant"; content: ContentBlockParam[] }[] = [];
  const push = (role: "user" | "assistant", blocks: ContentBlockParam[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last !== undefined && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const turn of history) {
    if (turn.role === "user") {
      push("user", turn.text === "" ? [] : [{ type: "text", text: turn.text }]);
    } else if (turn.role === "assistant") {
      const blocks: ContentBlockParam[] = turn.text === "" ? [] : [{ type: "text", text: turn.text }];
      for (const call of turn.toolCalls ?? []) blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
      // Replayed blocks lead the turn, unchanged; a turn with nothing else to say still drops whole.
      if (blocks.length > 0) blocks.unshift(...((turn.replay ?? []) as ContentBlockParam[]));
      push("assistant", blocks);
    } else {
      push(
        "user",
        turn.results.map((r): ToolResultBlockParam => ({
          type: "tool_result",
          tool_use_id: r.id,
          content: r.content,
          ...(r.is_error === true ? { is_error: true } : {}),
        })),
      );
    }
  }
  return out;
}
