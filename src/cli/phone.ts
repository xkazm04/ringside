import type { Clock } from "../clock.ts";
import type { SmsAdapter } from "../rules/adapters.ts";
import { confirmVerification, onSmsReply, startVerification } from "../rules/outbound.ts";
import { defaultLedger } from "../rules/types.ts";
import type { RingsideStore } from "../store/types.ts";
import { UsageError } from "./usage.ts";

const E164 = /^\+[1-9]\d{6,14}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface PhoneDeps {
  store: RingsideStore;
  sms: SmsAdapter;
  clock: Clock;
  playerId: string;
  out: (line: string) => void;
}

/** `phone verify|confirm|hours|stop|start`. Returns the exit code. */
export async function phoneCommand(deps: PhoneDeps, args: string[]): Promise<number> {
  const { store, sms, clock, playerId, out } = deps;
  const ledger = store.getLedger(playerId) ?? defaultLedger(playerId);
  const [sub, ...rest] = args;
  switch (sub) {
    case "verify": {
      const number = rest[0];
      if (number === undefined || !E164.test(number)) throw new UsageError("phone verify <number>: the number must be E.164, like +420600000001");
      const started = startVerification(ledger, number, clock);
      store.putLedger(playerId, started.ledger);
      await sms.send(number, `Your Ringside code is ${started.code}. It expires in 10 minutes.`);
      out(`code ${started.code} sent to ${number} (fake SMS); confirm with: ringside phone confirm ${started.code}`);
      return 0;
    }
    case "confirm": {
      const code = rest[0];
      if (code === undefined) throw new UsageError("phone confirm <code>");
      const number = ledger.pending_verification?.number;
      const result = confirmVerification(ledger, code, clock);
      store.putLedger(playerId, result.ledger);
      if (!result.verified) {
        out("wrong or expired code");
        return 1;
      }
      out(`verified ${number ?? ""}`);
      return 0;
    }
    case "hours": {
      const [start, end, tz = ledger.allowed_hours.tz] = rest;
      if (start === undefined || end === undefined || !HHMM.test(start) || !HHMM.test(end)) {
        throw new UsageError("phone hours <HH:MM> <HH:MM> [tz]");
      }
      if (!validTimeZone(tz)) throw new UsageError(`unknown time zone ${tz} (use an IANA name like Europe/Prague)`);
      store.putLedger(playerId, { ...ledger, allowed_hours: { start, end, tz } });
      out(`calls allowed ${start}-${end} ${tz}`);
      return 0;
    }
    case "stop":
    case "start": {
      const next = onSmsReply(ledger, sub.toUpperCase());
      store.putLedger(playerId, next);
      out(next.stopped ? "outbound calls stopped" : "outbound calls allowed again");
      return 0;
    }
    default:
      throw new UsageError("phone verify <number> | confirm <code> | hours <HH:MM> <HH:MM> [tz] | stop | start");
  }
}

function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
