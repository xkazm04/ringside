/** A tool the model may call during a call. `input_schema` is a JSON Schema object. */
export interface ToolSpec {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResult {
  id: string; // the ToolCall id it answers
  content: string;
  is_error?: boolean;
}

/**
 * One step of a call's history. A `tool_results` turn always follows the assistant turn whose
 * `toolCalls` it answers, one result per call (the tool_use / tool_result pair).
 */
export type Turn =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls?: ToolCall[]; replay?: unknown[] }
  | { role: "tool_results"; results: ToolResult[] };

export interface PerformerInput {
  system: string;
  history: Turn[];
  tools: ToolSpec[];
}

export interface PerformerOutput {
  text: string;
  toolCalls: ToolCall[];
  /**
   * Opaque blocks the same performer needs back unchanged on later turns (a model's thinking blocks),
   * stored on the assistant turn as `replay`. Omitted when there are none.
   */
  replay?: unknown[];
}

/** Plays a character for one model turn: streams spoken text to `onText`, returns the whole text and any tool calls. */
export interface Performer {
  turn(input: PerformerInput, onText: (chunk: string) => void): Promise<PerformerOutput>;
}
