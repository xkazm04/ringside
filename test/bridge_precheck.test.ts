import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { closedVerbProblem, precheck } from "../src/bridge/precheck.ts";
import type { Hello } from "../src/protocol/types.ts";

const hello: Hello = {
  game_id: "g",
  protocol: 1,
  verbs: [
    { verb: "pay", args: { amount: "int" } },
    { verb: "delay_delivery", args: { days: "int" } },
    { verb: "warn", args: { who: "string" } },
    { verb: "refuse", args: {} },
  ],
  limits: { max_pay_amount: 100 },
};

describe("precheck (the game decides)", () => {
  it("passes an int at or below its max_<verb>_<arg> limit and fails above it", () => {
    assert.equal(precheck(hello, "pay", { amount: 100 }), "pass");
    assert.equal(precheck(hello, "pay", { amount: 101 }), "fail");
  });

  it("passes when there is no limit for the argument", () => {
    assert.equal(precheck(hello, "delay_delivery", { days: 9999 }), "pass");
    assert.equal(precheck(hello, "warn", { who: "the mayor" }), "pass");
    assert.equal(precheck(hello, "refuse", {}), "pass");
  });

  it("fails what closed verbs would refuse", () => {
    assert.equal(precheck(hello, "bribe", { amount: 1 }), "fail");
    assert.equal(precheck(hello, "pay", { amount: "1" }), "fail");
    assert.equal(precheck(hello, "pay", { amount: 1.5 }), "fail");
    assert.equal(precheck(hello, "pay", {}), "fail");
    assert.equal(precheck(hello, "pay", { amount: 1, tip: 2 }), "fail");
  });
});

describe("closedVerbProblem", () => {
  it("is undefined for a declared verb with exactly its declared args", () => {
    assert.equal(closedVerbProblem(hello, "pay", { amount: 5 }), undefined);
    assert.equal(closedVerbProblem(hello, "refuse", {}), undefined);
  });

  it("names the problem otherwise", () => {
    assert.match(closedVerbProblem(hello, "bribe", {}) ?? "", /not declared/);
    assert.match(closedVerbProblem(hello, "pay", { sum: 5 }) ?? "", /no argument "sum"/);
    assert.match(closedVerbProblem(hello, "pay", {}) ?? "", /missing argument "amount"/);
    assert.match(closedVerbProblem(hello, "warn", { who: 3 }) ?? "", /must be string/);
    assert.match(closedVerbProblem(hello, "pay", { constructor: 1 }) ?? "", /no argument "constructor"/);
  });
});
