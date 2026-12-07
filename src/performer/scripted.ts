import type { Performer, PerformerInput, PerformerOutput, ToolCall } from "./types.ts";

export interface ScriptedTurn {
  text?: string;
  toolCalls?: ToolCall[];
}

/** A performer for tests: plays canned turns in order and records every input it was given. Empty queue -> throws. */
export class ScriptedPerformer implements Performer {
  readonly inputs: PerformerInput[] = [];
  readonly #queue: ScriptedTurn[];

  constructor(turns: ScriptedTurn[] = []) {
    this.#queue = [...turns];
  }

  push(...turns: ScriptedTurn[]): void {
    this.#queue.push(...turns);
  }

  get remaining(): number {
    return this.#queue.length;
  }

  async turn(input: PerformerInput, onText: (chunk: string) => void): Promise<PerformerOutput> {
    this.inputs.push(structuredClone(input));
    const next = this.#queue.shift();
    if (next === undefined) throw new Error("ScriptedPerformer: no scripted turn left");
    const text = next.text ?? "";
    if (text !== "") onText(text);
    return { text, toolCalls: structuredClone(next.toolCalls ?? []) };
  }
}
