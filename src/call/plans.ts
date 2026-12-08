import { randomUUID } from "node:crypto";
import type { GameLink } from "../bridge/link.ts";
import type { Clock } from "../clock.ts";
import { planCalls } from "../director/director.ts";
import type { CallSummary } from "../protocol/types.ts";
import type { PhoneAdapter, SmsAdapter } from "../rules/adapters.ts";
import { afterMiss, placeOutbound, recordPlaced } from "../rules/outbound.ts";
import { type CallPlan, defaultLedger } from "../rules/types.ts";
import type { RingsideStore } from "../store/types.ts";

/** The number outbound calls go to: the player's first verified number ("" when none, which the rules block). */
export function playerNumber(store: RingsideStore, playerId: string): string {
  return store.getLedger(playerId)?.verified_numbers[0] ?? "";
}

/** A plan the player can still pick up or miss: it must exist and be ringing. */
export function ringingPlan(store: RingsideStore, planId: string): CallPlan {
  const plan = store.getPlan(planId);
  if (plan === undefined) throw new Error(`no plan ${planId}`);
  if (plan.status !== "ringing") throw new Error(`plan ${planId} is ${plan.status}, not ringing`);
  return plan;
}

export interface MissDeps {
  store: RingsideStore;
  link: GameLink;
  sms: SmsAdapter;
  clock: Clock;
  playerId: string;
}

/**
 * The player let a ringing plan go: plan missed, ledger records the unanswered call, one SMS after a miss
 * (afterMiss keeps it to one until the player calls in), and the game hears `call_summary{outcome:"missed"}`.
 */
export async function missPlan(deps: MissDeps, planId: string): Promise<{ plan: CallPlan; smsSent: boolean; summary: CallSummary }> {
  const { store, link, sms, clock, playerId } = deps;
  const plan: CallPlan = { ...ringingPlan(store, planId), status: "missed" };
  const name = store.getSnapshot(plan.game_id)?.sheets[plan.character_id]?.name ?? plan.character_id;
  const ledger = recordPlaced(store.getLedger(playerId) ?? defaultLedger(playerId), plan, false, clock);
  const before = ledger.sms_after_miss_sent;
  const text = `${name} tried to call you. Call back with: ringside call ${plan.character_id}`;
  const next = await afterMiss(ledger, sms, playerNumber(store, playerId), text);
  store.putPlan(plan);
  store.putLedger(playerId, next);
  const summary: CallSummary = {
    call_id: randomUUID(),
    character_id: plan.character_id,
    direction: "outbound",
    outcome: "missed",
    summary: `${name} called the player, who did not pick up.`,
    memory_notes: [],
    promises: [],
    intent_ids: [],
  };
  link.deliver(plan.game_id, "call_summary", summary);
  return { plan, smsSent: !before && next.sms_after_miss_sent, summary };
}

/**
 * A ring nobody answered counts as a miss: every ringing plan whose `rang_at` (else `created_at`, for rings
 * from before rang_at existed) is at least `ringSeconds` old is missed through `missPlan`.
 * Known race: `ringside answer` in another process at the very moment serve expires the plan is last-writer-wins; there is no locking.
 */
export async function expireRinging(deps: MissDeps, ringSeconds: number): Promise<Array<{ plan: CallPlan; smsSent: boolean }>> {
  const now = deps.clock.now().getTime();
  const expired: Array<{ plan: CallPlan; smsSent: boolean }> = [];
  for (const plan of deps.store.listPlans()) {
    if (plan.status !== "ringing") continue;
    if (now - Date.parse(plan.rang_at ?? plan.created_at) < ringSeconds * 1000) continue;
    const { plan: missed, smsSent } = await missPlan(deps, plan.plan_id);
    expired.push({ plan: missed, smsSent });
  }
  return expired;
}

export interface TickDeps {
  store: RingsideStore;
  phone: PhoneAdapter;
  clock: Clock;
  playerId: string;
  /** Only this game; default every stored game. */
  gameId?: string;
}

/** The call the director would attempt right now per game, without storing it (a dry run); a retry carries its existing plan_id. */
export function planNow(store: RingsideStore, clock: Clock, gameId?: string): CallPlan[] {
  const games = gameId !== undefined ? [gameId] : store.listGames();
  const plans: CallPlan[] = [];
  for (const id of games) {
    const snapshot = store.getSnapshot(id);
    if (snapshot === undefined) continue;
    plans.push(...planCalls(snapshot, [...store.listPlans(), ...plans], clock));
  }
  return plans;
}

/** One director tick: pick at most one attempt per game (a new plan or a retried blocked one) and place it under the outbound rules. */
export async function directorTick(deps: TickDeps): Promise<CallPlan[]> {
  const placed: CallPlan[] = [];
  for (const plan of planNow(deps.store, deps.clock, deps.gameId)) {
    const number = playerNumber(deps.store, deps.playerId);
    placed.push(await placeOutbound({ store: deps.store, phone: deps.phone, clock: deps.clock, playerId: deps.playerId, number }, plan));
  }
  return placed;
}
