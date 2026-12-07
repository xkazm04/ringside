import type { CallPlan } from "./types.ts";

/** Places an outbound call. Twilio plugs in here later; v1 ships a fake that logs. */
export interface PhoneAdapter {
  ring(number: string, plan: CallPlan): Promise<void>;
}

export interface SmsAdapter {
  send(number: string, text: string): Promise<void>;
}
