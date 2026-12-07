import { createInterface } from "node:readline";
import type { CallSession } from "../call/session.ts";
import type { CallSummary } from "../protocol/types.ts";

export interface TalkIo {
  input: NodeJS.ReadableStream;
  /** stdout: the character's words (the session's onText also writes here) and the player prompt. */
  write: (text: string) => void;
  /** stderr: logs and model errors. */
  log: (line: string) => void;
  interactive: boolean;
}

/**
 * Runs a text call on a line stream: the character speaks first, then one exchange per player line.
 * `/hangup` ends the call as completed; EOF or Ctrl-C ends it as hung_up. A failed model turn is logged
 * and the player may try again.
 */
export async function talk(session: CallSession, io: TalkIo): Promise<CallSummary> {
  const name = session.sheet.name;
  const rl = createInterface({ input: io.input, terminal: io.interactive });
  rl.on("SIGINT", () => rl.close());
  // Take the iterator before the first await: it buffers from here on, so lines that arrive while the
  // character is still speaking (a piped script, a fast typist) wait their turn instead of being lost.
  const lines = rl[Symbol.asyncIterator]();
  const prompt = () => io.interactive && io.write("you> ");
  const exchange = async (run: () => Promise<string>): Promise<void> => {
    io.write(`${name}: `);
    try {
      await run();
    } catch (err) {
      io.log(`ringside: the character could not answer: ${(err as Error).message}`);
    }
    io.write("\n");
  };
  await exchange(() => session.open());
  let outcome: "completed" | "hung_up" = "hung_up";
  prompt();
  for (let next = await lines.next(); next.done !== true; next = await lines.next()) {
    const line = next.value.trim();
    if (line === "") {
      prompt();
      continue;
    }
    if (line === "/hangup") {
      outcome = "completed";
      break;
    }
    await exchange(() => session.say(line));
    prompt();
  }
  rl.close();
  const summary = await session.hangUp(outcome);
  io.log(`ringside: call ${session.callId} ended (${outcome}); call_summary queued with ${summary.intent_ids.length} intent(s)`);
  return summary;
}
