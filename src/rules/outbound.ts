import { randomInt } from "node:crypto";
import type { Clock } from "../clock.ts";
import type { RingsideStore } from "../store/types.ts";
import type { PhoneAdapter, SmsAdapter } from "./adapters.ts";
import { defaultLedger } from "./types.ts";
import type { CallPlan, OutboundLedger, RuleVerdict } from "./types.ts";

export const VERIFICATION_TTL_MS = 10 * 60_000;
/** Wrong codes allowed before the pending verification is discarded. */
export const VERIFICATION_MAX_ATTEMPTS = 5;

/** Carrier keywords (trimmed, case-insensitive) that opt a number out / back in. */
export const STOP_WORDS = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"] as const;
export const START_WORDS = ["START", "UNSTOP"] as const;

// ---- time helpers (ledger tz via Intl) ----

function partsIn(date: Date, tz: string): Record<string, string> {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const out: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) out[p.type] = p.value;
  return out;
}

/** "YYYY-MM-DD" of `date` in `tz`. */
export function localDate(date: Date, tz: string): string {
  const p = partsIn(date, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Minutes since local midnight of `date` in `tz`. */
export function localMinutes(date: Date, tz: string): number {
  const p = partsIn(date, tz);
  return Number(p.hour) * 60 + Number(p.minute);
}

function hhmm(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`bad HH:MM: ${s}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

/** True when `minutes` falls in [start, end); start > end wraps midnight; start == end is an empty window. */
export function inWindow(minutes: number, start: string, end: string): boolean {
  const s = hhmm(start);
  const e = hhmm(end);
  return s <= e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

// ---- checks ----

/** Every outbound rule, in a fixed order; the first that fails blocks the call. */
export function checkOutbound(ledger: OutboundLedger, plan: CallPlan, number: string, clock: Clock): RuleVerdict {
  const now = clock.now();
  const { tz, start, end } = ledger.allowed_hours;
  if (ledger.stopped) return { allowed: false, rule: "stopped", detail: "player replied STOP" };
  if (!plan.event_id) return { allowed: false, rule: "no_event", detail: "plan carries no event_id" };
  if (!ledger.verified_numbers.includes(number)) {
    return { allowed: false, rule: "unverified_number", detail: `${number} is not verified` };
  }
  if (ledger.silenced_until_inbound) {
    return { allowed: false, rule: "silenced_after_miss", detail: "silent until the player calls in" };
  }
  if (!inWindow(localMinutes(now, tz), start, end)) {
    return { allowed: false, rule: "outside_hours", detail: `allowed ${start}-${end} ${tz}` };
  }
  const today = localDate(now, tz);
  const placedToday = ledger.calls.filter((c) => localDate(new Date(c.at), tz) === today).length;
  if (placedToday >= ledger.max_calls_per_day) {
    return { allowed: false, rule: "daily_limit", detail: `${placedToday}/${ledger.max_calls_per_day} calls on ${today}` };
  }
  return { allowed: true };
}

// ---- ledger transitions (pure: return a new ledger) ----

/** Records an outbound placement. Re-recording the same plan_id updates `answered` instead of adding a call. */
export function recordPlaced(ledger: OutboundLedger, plan: CallPlan, answered: boolean, clock: Clock): OutboundLedger {
  const next = structuredClone(ledger);
  const prior = next.calls.find((c) => c.plan_id === plan.plan_id);
  if (prior) prior.answered = answered;
  else next.calls.push({ at: clock.now().toISOString(), plan_id: plan.plan_id, answered });
  return next;
}

/** After a missed call: one SMS (never after STOP), then silence until the player calls in. */
export async function afterMiss(
  ledger: OutboundLedger,
  sms: SmsAdapter,
  number: string,
  text: string,
): Promise<OutboundLedger> {
  const next = structuredClone(ledger);
  if (!next.sms_after_miss_sent && !next.stopped) {
    await sms.send(number, text);
    next.sms_after_miss_sent = true;
  }
  next.silenced_until_inbound = true;
  return next;
}

/** The player called in: outbound may resume and a later miss may earn one SMS again. */
export function onInbound(ledger: OutboundLedger): OutboundLedger {
  return { ...structuredClone(ledger), silenced_until_inbound: false, sms_after_miss_sent: false };
}

export function onSmsReply(ledger: OutboundLedger, body: string): OutboundLedger {
  const word = body.trim().toUpperCase();
  if ((STOP_WORDS as readonly string[]).includes(word)) return { ...structuredClone(ledger), stopped: true };
  if ((START_WORDS as readonly string[]).includes(word)) return { ...structuredClone(ledger), stopped: false };
  return structuredClone(ledger);
}

/** Starts verifying `number`: a 6-digit code valid for 10 minutes. `rng` returns [0, 1) (tests). */
export function startVerification(
  ledger: OutboundLedger,
  number: string,
  clock: Clock,
  rng?: () => number,
): { ledger: OutboundLedger; code: string } {
  const n = rng ? Math.floor(rng() * 1_000_000) % 1_000_000 : randomInt(0, 1_000_000);
  const code = String(n).padStart(6, "0");
  const expires_at = new Date(clock.now().getTime() + VERIFICATION_TTL_MS).toISOString();
  return { ledger: { ...structuredClone(ledger), pending_verification: { number, code, expires_at, attempts: 0 } }, code };
}

/** Adds the pending number when `code` matches before expiry. An expired code is discarded. */
export function confirmVerification(
  ledger: OutboundLedger,
  code: string,
  clock: Clock,
): { ledger: OutboundLedger; verified: boolean } {
  const next = structuredClone(ledger);
  const pending = next.pending_verification;
  if (!pending) return { ledger: next, verified: false };
  if (clock.now().getTime() >= Date.parse(pending.expires_at)) {
    delete next.pending_verification;
    return { ledger: next, verified: false };
  }
  if (code.trim() !== pending.code) {
    pending.attempts += 1;
    if (pending.attempts >= VERIFICATION_MAX_ATTEMPTS) delete next.pending_verification;
    return { ledger: next, verified: false };
  }
  delete next.pending_verification;
  if (!next.verified_numbers.includes(pending.number)) next.verified_numbers.push(pending.number);
  return { ledger: next, verified: true };
}

// ---- placing ----

export interface PlaceDeps {
  store: RingsideStore;
  phone: PhoneAdapter;
  clock: Clock;
  playerId: string;
  number: string;
}

/**
 * Checks every rule, sets `plan.status` (ringing | blocked, with `blocked_by`) on the given plan,
 * persists plan + ledger, and rings only when allowed. Returns the same plan object.
 */
export async function placeOutbound(deps: PlaceDeps, plan: CallPlan): Promise<CallPlan> {
  const { store, phone, clock, playerId, number } = deps;
  const ledger = store.getLedger(playerId) ?? defaultLedger(playerId);
  const verdict = checkOutbound(ledger, plan, number, clock);
  if (!verdict.allowed) {
    plan.status = "blocked";
    plan.blocked_by = verdict.rule;
    store.putPlan(plan);
    store.putLedger(playerId, ledger);
    process.stderr.write(`ringside: outbound ${plan.plan_id} blocked by ${verdict.rule}: ${verdict.detail}
`);
    return plan;
  }
  plan.status = "ringing";
  plan.rang_at = clock.now().toISOString();
  delete plan.blocked_by;
  store.putPlan(plan);
  store.putLedger(playerId, recordPlaced(ledger, plan, false, clock));
  await phone.ring(number, plan);
  return plan;
}
