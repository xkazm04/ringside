import type { ArgValue, Hello, Precheck } from "../protocol/types.ts";

/**
 * "The game decides" (docs/protocol.md): while the game is closed, every int argument `<arg>` of `<verb>`
 * must be at or below `hello.limits["max_<verb>_<arg>"]` when that limit exists. A missing limit is a pass.
 * A verb or argument the game never declared, a missing declared argument, or a value of the wrong type is a fail.
 */
export function precheck(hello: Hello, verb: string, args: Record<string, ArgValue>): Precheck {
  if (closedVerbProblem(hello, verb, args) !== undefined) return "fail";
  for (const [name, value] of Object.entries(args)) {
    if (typeof value !== "number") continue; // closedVerbProblem guarantees: a number here is a declared int
    const key = `max_${verb}_${name}`;
    const limit = Object.hasOwn(hello.limits, key) ? hello.limits[key] : undefined;
    if (limit !== undefined && value > limit) return "fail";
  }
  return "pass";
}

/**
 * "Closed verbs" (docs/protocol.md): returns why an intent may not be sent, or undefined when `verb` is
 * declared in `hello.verbs` and `args` carries exactly its declared argument names with the declared types.
 */
export function closedVerbProblem(hello: Hello, verb: string, args: Record<string, ArgValue>): string | undefined {
  const decl = hello.verbs.find((v) => v.verb === verb);
  if (decl === undefined) return `verb "${verb}" is not declared by game ${hello.game_id}`;
  for (const [name, value] of Object.entries(args)) {
    if (!Object.hasOwn(decl.args, name)) return `verb "${verb}" has no argument "${name}"`;
    const type = decl.args[name];
    const ok = type === "int" ? typeof value === "number" && Number.isInteger(value) : typeof value === "string";
    if (!ok) return `argument "${name}" of verb "${verb}" must be ${type}`;
  }
  for (const name of Object.keys(decl.args)) {
    if (!Object.hasOwn(args, name)) return `verb "${verb}" is missing argument "${name}"`;
  }
  return undefined;
}
