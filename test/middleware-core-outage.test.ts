// Core outages through the LangChain middleware: a timeout at the tool gate is
// retried inside the timeoutSeconds budget, then `onApiError` decides, and a
// fail-open is never silent (ERROR log). A non-refusal 4xx is not retried.

import { GovernanceAPIError } from "@openbox-ai/openbox-sdk-ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildScriptedAgent, humanTurn, isToolStart, makeScriptedCore, middlewareCause } from "./fakes.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("outages and request errors at the tool gate", () => {
  it("a timeout is retried, then fail_open lets the tool run once and logs an ERROR", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const core = makeScriptedCore({
      evaluate: (body) => (isToolStart(body) ? { hang: true } : { body: { verdict: "allow" } })
    });
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, {
      onApiError: "fail_open",
      timeoutSeconds: 1.2
    });

    const result = await agent.invoke(humanTurn("use tool"));

    expect(result.messages.at(-1)?.content).toBe("done");
    expect(core.evaluates.filter((b) => isToolStart(b))).toHaveLength(2); // retried inside the 1.2 s budget
    expect(toolRuns()).toBe(1);
    const logged = errors.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("action allowed without policy evaluation (fail_open)");
    expect(logged).toContain("TimeoutError");
    await openbox.close();
  });

  it("the same timeout under fail_closed blocks: the tool runs 0 times", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const core = makeScriptedCore({
      evaluate: (body) => (isToolStart(body) ? { hang: true } : { body: { verdict: "allow" } })
    });
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, {
      onApiError: "fail_closed",
      timeoutSeconds: 1.2
    });

    const error = middlewareCause(await agent.invoke(humanTurn("use tool")).catch((e: unknown) => e));

    expect(error).toBeInstanceOf(GovernanceAPIError);
    expect(toolRuns()).toBe(0);
    await openbox.close();
  });

  it("a 400 with no refusal is not retried, follows fail_open and logs an ERROR with Core's message", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const core = makeScriptedCore({
      evaluate: (body) =>
        isToolStart(body)
          ? { status: 400, body: { code: 400, message: "invalid event_type" } }
          : { body: { verdict: "allow" } }
    });
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, { onApiError: "fail_open" });

    await agent.invoke(humanTurn("use tool"));

    expect(core.evaluates.filter((b) => isToolStart(b))).toHaveLength(1);
    expect(toolRuns()).toBe(1);
    expect(errors.mock.calls.flat().map(String).join("\n")).toContain("HTTP 400 invalid event_type");
    await openbox.close();
  });
});
