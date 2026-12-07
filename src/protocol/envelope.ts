import { randomUUID } from "node:crypto";
import { type Clock, systemClock } from "../clock.ts";
import { type BodyOf, type Envelope, type MessageType, PROTOCOL_VERSION } from "./types.ts";

export function makeEnvelope<T extends MessageType>(type: T, body: BodyOf<T>, clock: Clock = systemClock): Envelope<T> {
  return { v: PROTOCOL_VERSION, type, id: randomUUID(), sent_at: clock.now().toISOString(), body };
}

export type ParseResult = { ok: true; envelope: Envelope } | { ok: false; error: string };

/** Validates an incoming frame against src/protocol/schemas. Implemented by WP1. */
export function parseEnvelope(_raw: string): ParseResult {
  throw new Error("parseEnvelope: not implemented (WP1)");
}
