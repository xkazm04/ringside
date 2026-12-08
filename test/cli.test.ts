import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MockCity } from "../examples/mock-city/city.ts";
import { type CallPlan, defaultLedger } from "../src/rules/types.ts";
import { FileStore } from "../src/store/file_store.ts";

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));

function home(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "ringside-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function cli(dir: string, args: string[], env: Record<string, string> = {}) {
  // cwd is the temp home: the CLI reads a `.env` from its working directory, and the repo's own must never reach a test.
  const r = spawnSync(process.execPath, [MAIN, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", RINGSIDE_HOME: dir, ...env },
    timeout: 20_000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A UTC calling window from two hours ago to two hours ahead (the CLI runs on the real clock). */
function aroundNow(): [string, string] {
  const at = (h: number) => `${String((new Date().getUTCHours() + h + 24) % 24).padStart(2, "0")}:00`;
  return [at(-2), at(3)];
}

function seed(dir: string): void {
  new FileStore(dir).putSnapshot({
    game_id: "gtai",
    hello: { game_id: "gtai", protocol: 1, verbs: [{ verb: "pay", args: { amount: "int" } }], limits: {} },
    sheets: {
      fixer: { id: "fixer", name: "Vex", voice: "v", language: "en", persona: "p", wants: "the debt paid", facts: [], memory: [], promises: [] },
    },
    events: [{ id: "e1", kind: "debt", involved: ["fixer"], summary: "The player owes Vex money.", rating: 0, urgency: 4 }],
    updated_at: "2026-12-07T12:00:00.000Z",
  });
}

test("cli: director --once prints the plan for a seeded store as a JSON line and stores nothing", (t) => {
  const dir = home(t);
  seed(dir);
  const r = cli(dir, ["director", "--once", "--game", "gtai"]);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  const plan = JSON.parse(lines[0]!) as CallPlan;
  assert.equal(plan.game_id, "gtai");
  assert.equal(plan.event_id, "e1");
  assert.equal(plan.character_id, "fixer");
  assert.equal(plan.status, "planned");
  assert.match(plan.goal, /owes Vex money/);
  assert.deepEqual(new FileStore(dir).listPlans(), []);
});

test("cli: director --once --place blocks without a verified number, rings with one", (t) => {
  const dir = home(t);
  seed(dir);
  const blocked = cli(dir, ["director", "--once", "--place"]);
  assert.equal(blocked.code, 0, blocked.stderr);
  assert.equal((JSON.parse(blocked.stdout.trim()) as CallPlan).blocked_by, "unverified_number");

  const verify = cli(dir, ["phone", "verify", "+420600000001"]);
  assert.equal(verify.code, 0, verify.stderr);
  const code = /code (\d{6})/.exec(verify.stdout)?.[1];
  assert.ok(code, verify.stdout);
  assert.equal(cli(dir, ["phone", "confirm", "000000x"]).code, 1);
  const confirm = cli(dir, ["phone", "confirm", code]);
  assert.equal(confirm.code, 0, confirm.stderr);
  assert.match(confirm.stdout, /verified \+420600000001/);
  assert.equal(cli(dir, ["phone", "hours", ...aroundNow(), "UTC"]).code, 0);

  const store = new FileStore(dir);
  store.putSnapshot({ ...store.getSnapshot("gtai")!, events: [...store.getSnapshot("gtai")!.events, { id: "e2", kind: "debt", involved: ["fixer"], summary: "Vex wants it today.", rating: 0, urgency: 5 }] });
  const rang = cli(dir, ["director", "--once", "--place"]);
  assert.equal(rang.code, 0, rang.stderr);
  const plan = JSON.parse(rang.stdout.trim()) as CallPlan;
  assert.equal(plan.status, "ringing");
  assert.match(rang.stderr, new RegExp(`RING ${plan.plan_id} fixer - answer with: ringside answer ${plan.plan_id}`));

  const missed = cli(dir, ["miss", plan.plan_id]);
  assert.equal(missed.code, 0, missed.stderr);
  assert.match(missed.stdout, /one SMS sent/);
  assert.equal(new FileStore(dir).listOutbox("gtai")[0]?.type, "call_summary");
});

test("cli: answer on a plan that already rang out exits 1 with 'missed, not ringing'", (t) => {
  const dir = home(t);
  new FileStore(dir).putPlan({ plan_id: "p9", game_id: "gtai", event_id: "e1", character_id: "fixer", goal: "g", created_at: "2026-12-07T12:00:00.000Z", status: "missed" });
  const r = cli(dir, ["answer", "p9"], { ANTHROPIC_API_KEY: "not-a-real-key" }); // fails on the plan before any model call
  assert.equal(r.code, 1);
  assert.match(r.stderr, /plan p9 is missed, not ringing/);
});

test("cli: call without ANTHROPIC_API_KEY is one stderr line and exit 2", (t) => {
  const dir = home(t);
  seed(dir);
  const r = cli(dir, ["call", "fixer"]);
  assert.equal(r.code, 2);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr.trim().split("\n").length, 1);
  assert.match(r.stderr, /ANTHROPIC_API_KEY/);
});

test("cli: a .env in the working directory fills unset variables; the environment wins", (t) => {
  const cwd = home(t);
  const fromFile = join(cwd, "home-from-file");
  const fromEnv = join(cwd, "home-from-env");
  writeFileSync(join(cwd, ".env"), `RINGSIDE_HOME=${fromFile}
`);
  const run = (env: Record<string, string>) =>
    spawnSync(process.execPath, [MAIN, "phone", "hours", "09:00", "18:00", "UTC"], {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", ...env },
      timeout: 20_000,
    });
  assert.equal(run({}).status, 0);
  assert.equal(new FileStore(fromFile).getLedger("default")?.allowed_hours.start, "09:00");
  assert.equal(run({ RINGSIDE_HOME: fromEnv }).status, 0);
  assert.equal(new FileStore(fromEnv).getLedger("default")?.allowed_hours.start, "09:00");
});

test("cli: usage errors exit 1 on stderr", (t) => {
  const dir = home(t);
  for (const args of [["bogus"], ["director"], ["phone", "verify", "12345"], ["phone", "hours", "25:00", "10:00"], ["answer", "nope"]]) {
    const r = cli(dir, args, { ANTHROPIC_API_KEY: "sk-test" });
    assert.equal(r.code, 1, `${args.join(" ")}: ${r.stderr}`);
    assert.notEqual(r.stderr, "");
  }
});

test("cli: serve runs the bridge and its director tick prints RING for a stored event", async (t) => {
  const dir = home(t);
  const store = new FileStore(dir);
  const [start, end] = aroundNow();
  store.putLedger("default", { ...defaultLedger("default", "UTC"), verified_numbers: ["+420600000001"], allowed_hours: { start, end, tz: "UTC" } });
  const child = spawn(process.execPath, [MAIN, "serve", "--port", "0"], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "", RINGSIDE_HOME: dir, RINGSIDE_DIRECTOR_MINUTES: "0.005" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  let city: MockCity | undefined;
  try {
    await until("the bridge to listen", () => /ws:\/\/127\.0\.0\.1:(\d+)/.test(stderr));
    const port = Number(/ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr)![1]);
    city = new MockCity({ url: `ws://127.0.0.1:${port}`, log: () => {} });
    await city.connect();
    city.sendNextEvent(); // evt-1: the late freighter, harbour_master, rating 0
    await until("a RING line", () => /^RING \S+ harbour_master - answer with: ringside answer \S+$/m.test(stdout), 8000);
    const planId = /^RING (\S+)/m.exec(stdout)![1]!;
    assert.equal(new FileStore(dir).getPlan(planId)?.status, "ringing");
  } finally {
    await city?.close();
    child.kill();
    await exited;
  }
});

async function until(what: string, cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("cli: status with no data directory says so, exits 0 and creates nothing", (t) => {
  const parent = home(t);
  const dir = join(parent, "not-yet");
  const r = cli(parent, ["status"], { RINGSIDE_HOME: dir });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /no data yet/);
  assert.ok(r.stdout.includes(dir), r.stdout);
  assert.equal(existsSync(dir), false);
});

test("cli: status on a populated store without serve lists characters and says not running", (t) => {
  const dir = home(t);
  seed(dir);
  const r = cli(dir, ["status"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /serve: not running/);
  assert.match(r.stdout, /fixer \(Vex\) - ringside call fixer/);
  assert.match(r.stdout, /number none - ringside phone verify/);
});
