import { randomUUID } from "node:crypto";
import type { GameLink } from "../bridge/link.ts";
import { closedVerbProblem, precheck } from "../bridge/precheck.ts";
import type { ArgValue, CharacterSheet, Hello, Intent, Precheck } from "../protocol/types.ts";
import type { ToolResult, ToolSpec } from "../performer/types.ts";
import { verbLine } from "./prompt.ts";

export const LOOKUP_TIMEOUT_MS = 1500;
export const MAX_EXCERPT = 500;

// Tool results are worded inside the fiction: the model echoes them, so they must never name the game or the tools.
export const NOTE_OFFLINE = "not settled yet; it gets decided later, off this call. Commit only conditionally, in your own words.";
export const NOTE_LIVE = "being decided right now; not settled yet. Commit only conditionally, in your own words.";

/** request_intent only when the game declared verbs (an empty enum is not a valid schema); lookup always. */
export function callTools(hello: Hello): ToolSpec[] {
  const tools: ToolSpec[] = [];
  if (hello.verbs.length > 0) {
    tools.push({
      name: "request_intent",
      description:
        "Ask the game to make something happen. The only way anything changes. Verbs and their arguments: " +
        `${hello.verbs.map((v) => verbLine(v.verb, v.args)).join("; ")}. ` +
        "Returns status and precheck; confirm nothing to the player before it returns.",
      input_schema: {
        type: "object",
        properties: {
          verb: { type: "string", enum: hello.verbs.map((v) => v.verb) },
          args: { type: "object", description: "Exactly the verb's declared arguments; int arguments are whole numbers." },
          excerpt: { type: "string", description: "The player's words that asked for it, quoted." },
        },
        required: ["verb", "args", "excerpt"],
      },
    });
  }
  tools.push({
    name: "lookup",
    description: "Look up a fact about the game world you do not know (money, dates, who is where). Takes a moment.",
    input_schema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
  });
  return tools;
}

export interface ToolContext {
  link: GameLink;
  hello: Hello;
  sheet: CharacterSheet;
  callId: string;
  /** The last thing the player said: the excerpt when the model gives none. */
  lastPlayerLine: string;
  /** Speaks a pause filler in role (the session prints and records it). */
  speak: (line: string) => void;
  lookupTimeoutMs?: number;
}

export interface IntentMade {
  intent: Intent;
  envelopeId: string;
}

export type ToolOutcome = { result: ToolResult; intent?: IntentMade; system?: string };

/** Runs one tool call. Invalid input is a tool error and delivers nothing. */
export async function runTool(ctx: ToolContext, id: string, name: string, input: Record<string, unknown>): Promise<ToolOutcome> {
  if (name === "request_intent") return requestIntent(ctx, id, input);
  if (name === "lookup") return lookup(ctx, id, input);
  return { result: { id, content: `unknown tool "${name}"`, is_error: true } };
}

function requestIntent(ctx: ToolContext, id: string, input: Record<string, unknown>): ToolOutcome {
  const fail = (why: string): ToolOutcome => ({ result: { id, content: `request_intent refused, nothing was sent: ${why}`, is_error: true } });
  const verb = input.verb;
  if (typeof verb !== "string") return fail("verb must be a string");
  const rawArgs = input.args ?? {};
  if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) return fail("args must be an object");
  const args: Record<string, ArgValue> = {};
  for (const [k, v] of Object.entries(rawArgs)) {
    if (typeof v !== "number" && typeof v !== "string") return fail(`argument "${k}" must be a number or a string`);
    args[k] = v;
  }
  const problem = closedVerbProblem(ctx.hello, verb, args);
  if (problem !== undefined) return fail(problem);
  const given = typeof input.excerpt === "string" && input.excerpt.trim() !== "" ? input.excerpt.trim() : ctx.lastPlayerLine;
  const check: Precheck = precheck(ctx.hello, verb, args);
  const intent: Intent = {
    intent_id: randomUUID(),
    call_id: ctx.callId,
    character_id: ctx.sheet.id,
    verb,
    args,
    excerpt: given.slice(0, MAX_EXCERPT),
    precheck: check,
  };
  let envelopeId: string;
  try {
    envelopeId = ctx.link.deliver(ctx.hello.game_id, "intent", intent);
  } catch (err) {
    return fail((err as Error).message);
  }
  const note = ctx.link.isConnected(ctx.hello.game_id) ? NOTE_LIVE : NOTE_OFFLINE;
  return {
    result: { id, content: JSON.stringify({ status: "queued", precheck: check, note }) },
    intent: { intent, envelopeId },
    system: `intent ${verb} ${JSON.stringify(args)} queued, precheck ${check}`,
  };
}

async function lookup(ctx: ToolContext, id: string, input: Record<string, unknown>): Promise<ToolOutcome> {
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (question === "") return { result: { id, content: "lookup needs a question", is_error: true } };
  const filler = fillerLine(ctx.sheet.language, question);
  ctx.speak(filler);
  const live = await ctx.link.ask(ctx.hello.game_id, ctx.sheet.id, ctx.callId, question, ctx.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS);
  const source = live !== undefined ? "game" : "snapshot";
  const answer = live ?? snapshotAnswer(ctx.hello, ctx.sheet);
  return {
    result: { id, content: JSON.stringify({ source, answer, you_already_said: filler }) },
    system: `lookup "${question}" answered from ${source}`,
  };
}

/** What the bridge knows while the game is silent: the hello limits and the character's facts. */
export function snapshotAnswer(hello: Hello, sheet: CharacterSheet): string {
  const limits = Object.entries(hello.limits).map(([k, v]) => `${k} = ${v}`);
  const facts = sheet.facts.map((f) => f.text);
  if (limits.length === 0 && facts.length === 0) return "No fresh news; answer only from what you already know.";
  const parts = ["No fresh news; this is the last you heard."];
  if (limits.length > 0) parts.push(`Limits: ${limits.join("; ")}.`);
  if (facts.length > 0) parts.push(`Facts: ${facts.join(" ")}`);
  return parts.join(" ");
}

const FILLERS: Record<string, string[]> = {
  en: ["Hang on, let me check.", "One second.", "Hold on a moment.", "Let me look."],
  cs: ["Moment, podívám se.", "Vydrž chvilku.", "Počkej, mrknu na to.", "Sekundu."],
};

/** A short in-role pause line in the sheet's language (English for any language without a list). Not from the model. */
export function fillerLine(language: string, seed: string): string {
  const lines = FILLERS[language.toLowerCase()] ?? FILLERS.en!;
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return lines[h % lines.length]!;
}
