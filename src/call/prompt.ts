import type { RecallRecord } from "../store/types.ts";
import type { CallDirection, CharacterSheet, Fact, Hello, WorldEvent } from "../protocol/types.ts";
import type { CallPlan } from "../rules/types.ts";

export interface PromptInput {
  sheet: CharacterSheet;
  hello: Hello;
  /** Gated events (the store keeps only gated ones); only those involving the character are used. */
  events: WorldEvent[];
  direction: CallDirection;
  plan?: CallPlan;
  /** The current time from the session's Clock: events whose `expires_at` is at or before it are left out. */
  now: Date;
  /** Intent-result facts the bridge kept for this character; shown with the sheet's facts. */
  resultFacts?: Fact[];
  /** What Ringside itself remembers of earlier calls; shown with the sheet's memory and promises. */
  recall?: RecallRecord;
}

const RULES = [
  "Stay in character the whole call. Everything you write is spoken aloud on the line, word for word, so write only the words you say: no actions, sounds or descriptions in asterisks or brackets, no lists. Short spoken sentences, one to three at a time.",
  "People are careful on the phone. Allude to violence, crime and anything explicit; never describe it.",
  "You can only change things in the game through the request_intent tool. Never agree to, confirm or promise a request before request_intent has returned.",
  'When request_intent returns precheck "pass", commit only conditionally ("If the money\'s there, Friday."): the game gives the binding answer later. When it returns "fail", decline in your own words and in role.',
  "When what the player asks fits none of your verbs, nothing changes: say so in role, or steer back to what you want.",
  "Use the lookup tool when you need a fact about the game you do not know; never invent numbers.",
  // v1 is a text call the player starts from the CLI. Phase 1 (real voice calls) must add an up-front
  // AI disclosure on every call, as phone regulators require; this rule alone is not enough there.
  "Your tools, the game and its rules work behind the scenes: never name them to the player, and keep tool wording out of what you say.",
  "Never mention being an AI, a model or a game unless the player sincerely asks whether they are talking to a real person; then answer honestly and briefly.",
];

/** The character's system prompt: who they are, what they know, what this call is for, and the rules of the line. */
export function buildSystemPrompt(input: PromptInput): string {
  const { sheet, direction, plan } = input;
  const parts: string[] = [];
  parts.push(`You are ${sheet.name} (${sheet.id}). You are on the phone with the player. Speak ${languageName(sheet.language)}.`);
  parts.push(`Who you are: ${sheet.persona}`);
  // A sheet describes the voice ("crackly like a fax line"); unframed, the model narrates it as *a dry crackle*.
  parts.push(`How you sound (show it only through your choice of words; never describe sounds, the line or your body): ${sheet.voice}`);
  parts.push(`What you want: ${sheet.wants}`);
  if (sheet.lies_about !== undefined) parts.push(`You lie about, or dodge questions on: ${sheet.lies_about}`);
  if (direction === "outbound") {
    parts.push(`You called the player.${plan !== undefined ? ` Why you are calling: ${plan.goal}` : ""}`);
  } else {
    parts.push("The player called you. Answer the phone the way you would.");
  }
  if (input.hello.now_game !== undefined) parts.push(`Now, in the story: ${input.hello.now_game}`);
  section(parts, "What you know", unique([...sheet.facts, ...(input.resultFacts ?? [])].map((f) => f.text), (t) => t));
  section(parts, "What has happened lately (phone-safe)", involving(input.events, sheet.id, input.now).map((e) => `${e.summary} (${e.kind})`));
  section(parts, "What you remember from earlier calls", unique([...sheet.memory, ...(input.recall?.notes ?? [])], (m) => m.note).map((m) => `${m.at.slice(0, 10)}: ${m.note}`));
  section(parts, "Promises on the table", unique([...sheet.promises, ...(input.recall?.promises ?? [])], (p) => JSON.stringify([p.by, p.text])).map((p) => `${p.by === "player" ? "The player" : "You"} promised: ${p.text}`));
  section(parts, "Things you can ask the game for (request_intent verbs)", input.hello.verbs.map((v) => verbLine(v.verb, v.args)));
  section(parts, "Rules of the line", RULES);
  return parts.join("\n\n");
}

/** Keeps the first of each item by key, preserving order (sheet first, then what Ringside kept). */
function unique<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((i) => {
    const k = key(i);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function section(parts: string[], title: string, lines: string[]): void {
  if (lines.length === 0) return;
  parts.push(`${title}:\n${lines.map((l) => `- ${l}`).join("\n")}`);
}

/** The character's events that have not expired; an unparseable `expires_at` counts as never expiring. */
function involving(events: WorldEvent[], characterId: string, now: Date): WorldEvent[] {
  return events.filter((e) => {
    if (!e.involved.includes(characterId)) return false;
    const expires = e.expires_at === undefined ? Number.NaN : Date.parse(e.expires_at);
    return Number.isNaN(expires) || expires > now.getTime();
  });
}

export function verbLine(verb: string, args: Record<string, string>): string {
  const names = Object.entries(args).map(([name, type]) => `${name}: ${type}`);
  return `${verb}(${names.join(", ")})`;
}

const LANGUAGES: Record<string, string> = { en: "English", cs: "Czech", de: "German", fr: "French", es: "Spanish", pl: "Polish" };

/** `character_sheet.language` is free text: a known code becomes its name, anything else is used as given. */
function languageName(language: string): string {
  return LANGUAGES[language.toLowerCase()] ?? language;
}

export const SUMMARY_SYSTEM = [
  "You write the after-call notes for a game character's phone call with the player.",
  'Reply with ONE JSON object and nothing else: {"summary": string, "memory_notes": [string], "promises": [{"by": "player" | "character", "text": string}]}.',
  "summary: one or two plain sentences on what was said and agreed. memory_notes: short things the character should remember next time.",
  "promises: only explicit commitments made on this call. Keep it phone-safe: allude, never describe violence or explicit content.",
  "Write it all in the story's own words, as the character would remember it: these notes come back into the character's next call, so never name request verbs, prechecks, tools, queues or the game.",
].join("\n");
