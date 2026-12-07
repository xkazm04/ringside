import type { Performer } from "../performer/types.ts";
import type { CharacterSheet, Intent, PromiseBy } from "../protocol/types.ts";
import type { TranscriptLine } from "../store/types.ts";
import { SUMMARY_SYSTEM } from "./prompt.ts";

export interface SummaryParts {
  summary: string;
  memory_notes: string[];
  promises: { by: PromiseBy; text: string }[];
}

export interface SummaryInput {
  sheet: CharacterSheet;
  transcript: TranscriptLine[];
  intents: Intent[];
}

export type Summarizer = (input: SummaryInput) => Promise<SummaryParts>;

const MAX_NOTES = 8;

/** One extra performer call (no tools, nothing streamed to the player) that returns JSON; anything unusable -> fallback. */
export function performerSummarizer(performer: Performer): Summarizer {
  return async (input) => {
    let text: string;
    try {
      const out = await performer.turn({ system: SUMMARY_SYSTEM, history: [{ role: "user", text: renderTranscript(input) }], tools: [] }, () => {});
      text = out.text;
    } catch {
      return fallbackSummary(input);
    }
    return parseSummary(text) ?? fallbackSummary(input);
  };
}

function renderTranscript({ sheet, transcript, intents }: SummaryInput): string {
  const who = (l: TranscriptLine) => (l.speaker === "player" ? "Player" : l.speaker === "character" ? sheet.name : "(system)");
  const lines = transcript.map((l) => `${who(l)}: ${l.text}`);
  const made = intents.map((i) => `${i.verb} ${JSON.stringify(i.args)} (precheck ${i.precheck})`);
  return `Character: ${sheet.name} (${sheet.id})\n\nTranscript:\n${lines.join("\n")}\n\nRequests sent to the game: ${made.length > 0 ? made.join("; ") : "none"}`;
}

/** Reads the first JSON object in `text`; undefined unless it has a non-empty summary. Bad notes/promises are dropped. */
export function parseSummary(text: string): SummaryParts | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.summary !== "string" || v.summary.trim() === "") return undefined;
  const notes = Array.isArray(v.memory_notes) ? v.memory_notes.filter((n): n is string => typeof n === "string" && n.trim() !== "") : [];
  const promises: SummaryParts["promises"] = [];
  for (const p of Array.isArray(v.promises) ? v.promises : []) {
    if (typeof p !== "object" || p === null) continue;
    const { by, text: t } = p as Record<string, unknown>;
    if ((by === "player" || by === "character") && typeof t === "string" && t.trim() !== "") promises.push({ by, text: t.trim() });
  }
  return { summary: v.summary.trim(), memory_notes: notes.slice(0, MAX_NOTES).map((n) => n.trim()), promises: promises.slice(0, MAX_NOTES) };
}

/** Deterministic notes when no model summary is available: who, how long, which requests went to the game. */
export function fallbackSummary({ sheet, transcript, intents }: SummaryInput): SummaryParts {
  const spoken = transcript.filter((l) => l.speaker !== "system").length;
  const asked = intents.map((i) => i.verb);
  const summary = `Phone call with ${sheet.name}: ${spoken} line${spoken === 1 ? "" : "s"}${asked.length > 0 ? `; requested ${asked.join(", ")}` : "; nothing was requested"}.`;
  const notes = intents.map((i) => `The player asked for ${i.verb} ${JSON.stringify(i.args)}.`);
  return { summary, memory_notes: notes.slice(0, MAX_NOTES), promises: [] };
}
