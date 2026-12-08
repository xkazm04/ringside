/** Per-player outbound state. Enforced in Ringside, never left to the director. */
export interface OutboundLedger {
  player_id: string;
  verified_numbers: string[]; // E.164
  pending_verification?: { number: string; code: string; expires_at: string; attempts: number }; // wrong tries so far
  allowed_hours: { start: string; end: string; tz: string }; // "HH:MM" in IANA tz; start > end wraps midnight
  max_calls_per_day: number; // 2
  calls: { at: string; plan_id: string; answered: boolean }[]; // outbound placements, newest last
  sms_after_miss_sent: boolean; // one text after a missed call, then silence
  silenced_until_inbound: boolean;
  stopped: boolean; // STOP received
}

export type PlanStatus = "planned" | "ringing" | "answered" | "missed" | "blocked";

export interface CallPlan {
  plan_id: string;
  game_id: string;
  event_id: string; // never empty: no call without an event
  character_id: string;
  goal: string;
  created_at: string;
  status: PlanStatus;
  blocked_by?: RuleId;
  /** ISO time the phone rang (not a wire type); an unanswered ring expires from here. */
  rang_at?: string;
}

export type RuleId =
  | "unverified_number"
  | "outside_hours"
  | "daily_limit"
  | "silenced_after_miss"
  | "stopped"
  | "no_event";

export type RuleVerdict = { allowed: true } | { allowed: false; rule: RuleId; detail: string };

export function defaultLedger(playerId: string, tz = "Europe/Prague"): OutboundLedger {
  return {
    player_id: playerId,
    verified_numbers: [],
    allowed_hours: { start: "10:00", end: "21:00", tz },
    max_calls_per_day: 2,
    calls: [],
    sms_after_miss_sent: false,
    silenced_until_inbound: false,
    stopped: false,
  };
}
