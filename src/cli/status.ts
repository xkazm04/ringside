import { isRetryable } from "../director/director.ts";
import type { Clock } from "../clock.ts";
import { DEFAULT_PLAYER } from "../call/session.ts";
import { localDate } from "../rules/outbound.ts";
import { defaultLedger } from "../rules/types.ts";
import type { RingsideStore } from "../store/types.ts";

export interface StatusOptions {
  clock: Clock;
  /** What the caller learned about a running serve; undefined when serve is not running. */
  serve?: { pid: number; port: number; connected: Record<string, boolean> };
  playerId?: string;
}

/** The status report, one line each; read-only. */
export function statusLines(store: RingsideStore, opts: StatusOptions): string[] {
  const now = opts.clock.now();
  const lines: string[] = [];
  const games = store.listGames();
  lines.push(opts.serve === undefined ? "serve: not running" : `serve: running (pid ${opts.serve.pid}, port ${opts.serve.port})`);
  if (games.length === 0) lines.push("games: none stored yet");
  for (const id of games) {
    const snap = store.getSnapshot(id);
    const link = opts.serve === undefined ? "" : opts.serve.connected[id] === true ? ", connected" : ", offline";
    lines.push(`game ${id}${link}; ${store.listOutbox(id).length} envelope(s) waiting in the outbox; snapshot updated ${snap?.updated_at ?? "never"}`);
    for (const sheet of Object.values(snap?.sheets ?? {})) lines.push(`  ${sheet.id} (${sheet.name}) - ringside call ${sheet.id}${games.length > 1 ? ` --game ${id}` : ""}`);
  }
  const plans = store.listPlans();
  const ringing = plans.filter((p) => p.status === "ringing");
  lines.push(ringing.length === 0 ? "ringing: none" : "ringing:");
  for (const p of ringing) {
    lines.push(`  ${p.plan_id} ${p.character_id} (${p.game_id}) rang ${p.rang_at ?? p.created_at}`);
    lines.push(`    ringside answer ${p.plan_id}   |   ringside miss ${p.plan_id}`);
  }
  const blocked = plans.filter((p) => isRetryable(p, now.getTime()));
  lines.push(blocked.length === 0 ? "blocked, will retry: none" : "blocked, will retry:");
  for (const p of blocked) lines.push(`  ${p.plan_id} ${p.character_id} (${p.game_id}) blocked by ${p.blocked_by}`);
  const playerId = opts.playerId ?? DEFAULT_PLAYER;
  const ledger = store.getLedger(playerId) ?? defaultLedger(playerId);
  const { start, end, tz } = ledger.allowed_hours;
  const today = localDate(now, tz);
  const placed = ledger.calls.filter((c) => localDate(new Date(c.at), tz) === today).length;
  lines.push(`phone: ${ledger.verified_numbers.length > 0 ? `verified ${ledger.verified_numbers.join(", ")}` : "number none - ringside phone verify <number>"}`);
  lines.push(`  calls allowed ${start}-${end} ${tz}; placed today ${placed}/${ledger.max_calls_per_day}`);
  lines.push(`  stopped: ${ledger.stopped ? "yes - ringside phone start" : "no"}; silenced until you call in: ${ledger.silenced_until_inbound ? "yes" : "no"}`);
  return lines;
}
