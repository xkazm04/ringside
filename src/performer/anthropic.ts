import type {
  ContentBlockParam,
  MessageCreateParamsStreaming,
  MessageParam,
  RawMessageStreamEvent,
  ToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/messages";
import type { Performer, PerformerInput, PerformerOutput, ToolCall, Turn } from "./types.ts";

export const DEFAULT_MODEL = "claude-haiku-5-5";
export const DEFAULT_MAX_TOKENS = 300;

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
    create(params: MessageCreateParamsStreaming): PromiseLike<AsyncIterable<RawMessageStreamEvent>>;
  };
}

export interface AnthropicPerformerOptions {
  client: MessagesClient;
  model?: string;
  maxTokens?: number;
}

/** Streams one model turn through the Messages API: text deltas go to onText, tool_use blocks are collected. */
export class AnthropicPerformer implements Performer {
  readonly model: string;
  readonly #client: MessagesClient;
  readonly #maxTokens: number;

  constructor(options: AnthropicPerformerOptions) {
    this.#client = options.client;
    this.model = options.model ?? DEFAULT_MODEL;
    this.#maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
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
    const params: MessageCreateParamsStreaming = {
      model: this.model,
      max_tokens: this.#maxTokens,
      system: input.system,
      messages: toMessages(input.history),
      stream: true,
    };
    if (input.tools.length > 0) {
      params.tools = input.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema as { type: "object" } }));
    }
    const stream = await this.#client.messages.create(params);
    let text = "";
    const tools = new Map<number, { id: string; name: string; json: string }>();
    const toolCalls: ToolCall[] = [];
    for await (const event of stream) {
      if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
        tools.set(event.index, { id: event.content_block.id, name: event.content_block.name, json: "" });
      } else if (event.type === "content_block_delta") {
        if (event.delta.type === "text_delta") {
          text += event.delta.text;
          onText(event.delta.text);
        } else if (event.delta.type === "input_json_delta") {
          const tool = tools.get(event.index);
          if (tool !== undefined) tool.json += event.delta.partial_json;
        }
      } else if (event.type === "content_block_stop") {
        const tool = tools.get(event.index);
        if (tool === undefined) continue;
        tools.delete(event.index);
        toolCalls.push({ id: tool.id, name: tool.name, input: parseInput(tool.json) });
      }
    }
    return { text, toolCalls };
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
