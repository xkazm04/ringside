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

export interface TalkResult {
  summary: CallSummary;
  /** True when a model error that no retry can fix (bad key, bad model, refused request) ended the call. */
  fatal: boolean;
}

/** The hint for an error that every further turn would repeat (HTTP 400/401/403/404 from the model API), else undefined. */
function fatalHint(err: unknown): string | undefined {
  const status = typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
  const message = (err as Error | undefined)?.message ?? String(err);
  switch (status) {
    case 401:
    case 403:
      return `the model API refused the key (${status}): check ANTHROPIC_API_KEY`;
    case 404:
      return `the model API does not know the model (404): check RINGSIDE_MODEL`;
    case 400:
      return `the model API refused the request (400): ${message}`;
    default:
      return undefined;
  }
}

/**
 * Runs a text call on a line stream: the character speaks first, then one exchange per player line.
 * `/hangup` ends the call as completed; EOF or Ctrl-C ends it as hung_up. A failed model turn is logged
 * and the player may try again, except a fatal one (bad key or model): that hangs up at once.
 */
export async function talk(session: CallSession, io: TalkIo): Promise<TalkResult> {
  const name = session.sheet.name;
  const rl = createInterface({ input: io.input, terminal: io.interactive });
  rl.on("SIGINT", () => rl.close());
  // Take the iterator before the first await: it buffers from here on, so lines that arrive while the
  // character is still speaking (a piped script, a fast typist) wait their turn instead of being lost.
  const lines = rl[Symbol.asyncIterator]();
  const prompt = () => io.interactive && io.write("you> ");
  let fatal = false;
  const exchange = async (run: () => Promise<string>): Promise<void> => {
    io.write(`${name}: `);
    try {
      await run();
    } catch (err) {
      const hint = fatalHint(err);
      if (hint !== undefined) {
        fatal = true;
        io.log(`ringside: ${hint}; hanging up`);
      } else {
        io.log(`ringside: the character could not answer: ${(err as Error).message}`);
      }
    }
    io.write("\n");
  };
  await exchange(() => session.open());
  let outcome: "completed" | "hung_up" = "hung_up";
  while (!fatal) {
    prompt();
    const next = await lines.next();
    if (next.done === true) break;
    const line = next.value.trim();
    if (line === "") continue;
    if (line === "/hangup") {
      outcome = "completed";
      break;
    }
    await exchange(() => session.say(line));
  }
  rl.close();
  const summary = await session.hangUp(outcome);
  io.log(`ringside: call ${session.callId} ended (${outcome}); call_summary queued with ${summary.intent_ids.length} intent(s)`);
  return { summary, fatal };
}
