// Core's refusal contract through the LangChain middleware: a deliberate
// refusal (401/402/403, or `refusal: true`) blocks the tool whatever
// `onApiError` says — the tool body never runs and the request is not retried.

import { GovernanceRefusalError } from "@openbox-ai/openbox-sdk-ts";
import { describe, expect, it } from "vitest";

import { buildScriptedAgent, humanTurn, isToolStart, makeScriptedCore, middlewareCause } from "./fakes.js";

const QUOTA_402 = {
  code: 402,
  message: "evaluation limit reached (1000/1000 this month). Visit Billing to activate your plan.",
  refusal: true,
  refusal_reason: "EVALUATION_CAP_REACHED",
  error: "quota_exceeded",
  current: 1000,
  limit: 1000,
  upgrade_url: "https://platform.openbox.ai/billing"
};

describe("a Core refusal blocks the tool under fail_open", () => {
  it("a 402 quota refusal at the tool gate: GovernanceRefusalError, the tool runs 0 times, no retry", async () => {
    const core = makeScriptedCore({
      evaluate: (body) => (isToolStart(body) ? { status: 402, body: QUOTA_402 } : { body: { verdict: "allow" } })
    });
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, { onApiError: "fail_open" });

    const error = middlewareCause(await agent.invoke(humanTurn("use tool")).catch((e: unknown) => e));

    expect(error).toBeInstanceOf(GovernanceRefusalError);
    const refusal = error as GovernanceRefusalError;
    expect(refusal.httpStatus).toBe(402);
    expect(refusal.refusalReason).toBe("EVALUATION_CAP_REACHED");
    expect(refusal.upgradeUrl).toBe("https://platform.openbox.ai/billing");
    expect(refusal.message).toContain("evaluation limit reached");
    expect(toolRuns()).toBe(0);
    expect(core.evaluates.filter((b) => isToolStart(b))).toHaveLength(1);
    await openbox.close();
  });

  it("a 402 whose body is not a JSON object still blocks on the status code", async () => {
    const core = makeScriptedCore({
      evaluate: (body) => (isToolStart(body) ? { status: 402, body: "" } : { body: { verdict: "allow" } })
    });
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, { onApiError: "fail_open" });

    const error = middlewareCause(await agent.invoke(humanTurn("use tool")).catch((e: unknown) => e));

    expect(error).toBeInstanceOf(GovernanceRefusalError);
    expect(toolRuns()).toBe(0);
    await openbox.close();
  });
});
