import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type Clock, systemClock } from "../clock.ts";
import { BRIDGE_TO_GAME, type BodyOf, type Envelope, GAME_TO_BRIDGE, type MessageType, PROTOCOL_VERSION } from "./types.ts";

export function makeEnvelope<T extends MessageType>(type: T, body: BodyOf<T>, clock: Clock = systemClock): Envelope<T> {
  return { v: PROTOCOL_VERSION, type, id: randomUUID(), sent_at: clock.now().toISOString(), body };
}

export type ParseResult = { ok: true; envelope: Envelope } | { ok: false; error: string };

/** Validates an incoming frame against src/protocol/schemas: envelope first, then the body schema of its type. */
export function parseEnvelope(raw: string): ParseResult {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, error: "not JSON" };
  }
  const schemas = loadSchemas();
  const envelopeError = check(value, schemas.envelope, "");
  if (envelopeError !== undefined) return { ok: false, error: envelopeError };
  const type = (value as { type: MessageType }).type;
  const bodyError = check((value as { body: unknown }).body, schemas.bodies[type], "body");
  if (bodyError !== undefined) return { ok: false, error: bodyError };
  return { ok: true, envelope: value as Envelope };
}

// ---- a JSON Schema subset, enough for src/protocol/schemas (draft 2020-12 keywords listed below) ----

interface Schema {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  format?: "date-time";
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean | Schema;
  items?: Schema;
}

const KEYWORDS = new Set(["$schema", "$id", "title", "description", "type", "const", "enum", "minimum", "maximum", "minLength", "format", "required", "properties", "additionalProperties", "items"]);
const MESSAGE_TYPES: MessageType[] = [...GAME_TO_BRIDGE, ...BRIDGE_TO_GAME];
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]00:00)$/;

let cache: { envelope: Schema; bodies: Record<MessageType, Schema> } | undefined;

function loadSchemas(): { envelope: Schema; bodies: Record<MessageType, Schema> } {
  if (cache !== undefined) return cache;
  const read = (name: string): Schema => {
    const schema = JSON.parse(readFileSync(new URL(`./schemas/${name}.schema.json`, import.meta.url), "utf8")) as Schema;
    assertSupported(schema, name);
    return schema;
  };
  const bodies = {} as Record<MessageType, Schema>;
  for (const t of MESSAGE_TYPES) bodies[t] = read(t);
  cache = { envelope: read("envelope"), bodies };
  return cache;
}

/** A keyword the checker does not know would be silently ignored, so the schemas and the checker could drift. */
function assertSupported(schema: Schema, where: string): void {
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key)) throw new Error(`schema ${where}: unsupported keyword ${key}`);
  }
  for (const [k, sub] of Object.entries(schema.properties ?? {})) assertSupported(sub, `${where}.${k}`);
  if (typeof schema.additionalProperties === "object") assertSupported(schema.additionalProperties, `${where}.*`);
  if (schema.items !== undefined) assertSupported(schema.items, `${where}[]`);
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(actual: string, wanted: string): boolean {
  return actual === wanted || (wanted === "number" && actual === "integer");
}

/** Returns the first problem as "<path>: <reason>", or undefined when the value fits. */
function check(value: unknown, schema: Schema, path: string): string | undefined {
  const at = path === "" ? "envelope" : path;
  const actual = typeOf(value);
  if (schema.type !== undefined) {
    const wanted = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!wanted.some((w) => typeMatches(actual, w))) return `${at}: expected ${wanted.join("|")}, got ${actual}`;
  }
  if ("const" in schema && value !== schema.const) return `${at}: must be ${JSON.stringify(schema.const)}`;
  if (schema.enum !== undefined && !schema.enum.includes(value)) return `${at}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`;
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${at}: must be >= ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${at}: must be <= ${schema.maximum}`;
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${at}: must not be empty`;
    if (schema.format === "date-time" && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) return `${at}: must be an ISO-8601 UTC time`;
  }
  if (actual === "array" && schema.items !== undefined) {
    const items = value as unknown[];
    for (let i = 0; i < items.length; i++) {
      const err = check(items[i], schema.items, `${path}[${i}]`);
      if (err !== undefined) return err;
    }
  }
  if (actual === "object") return checkObject(value as Record<string, unknown>, schema, path);
  return undefined;
}

function checkObject(value: Record<string, unknown>, schema: Schema, path: string): string | undefined {
  const prefix = path === "" ? "" : `${path}.`;
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(value, key)) return `${prefix}${key}: required`;
  }
  for (const [key, v] of Object.entries(value)) {
    const sub = schema.properties !== undefined && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
    // Optional keys are omitted, never null: a known key with null fails its type. Unknown keys are tolerated.
    if (sub !== undefined) {
      const err = check(v, sub, `${prefix}${key}`);
      if (err !== undefined) return err;
    } else if (typeof schema.additionalProperties === "object") {
      const err = check(v, schema.additionalProperties, `${prefix}${key}`);
      if (err !== undefined) return err;
    } else if (schema.additionalProperties === false) {
      return `${prefix}${key}: not allowed`;
    }
  }
  return undefined;
}
