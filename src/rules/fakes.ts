import type { PhoneAdapter, SmsAdapter } from "./adapters.ts";
import type { CallPlan } from "./types.ts";

/** A phone that never dials: records every ring and logs one line to stderr. */
export class FakePhone implements PhoneAdapter {
  rings: { number: string; plan: CallPlan }[] = [];

  async ring(number: string, plan: CallPlan): Promise<void> {
    this.rings.push({ number, plan: structuredClone(plan) });
    process.stderr.write(`ringside: [fake phone] ring ${number} as ${plan.character_id} (plan ${plan.plan_id})\n`);
  }
}

/** An SMS gateway that never sends: records every text and logs one line to stderr. */
export class FakeSms implements SmsAdapter {
  sent: { number: string; text: string }[] = [];

  async send(number: string, text: string): Promise<void> {
    this.sent.push({ number, text });
    process.stderr.write(`ringside: [fake sms] to ${number}: ${text}\n`);
  }
}
