// Core outages through the LangChain middleware: the first attempt gets the
// whole timeoutSeconds (a slow Core that answers in time is enforced), a fast
// failure is retried with the budget it left, then `onApiError` decides, and a
// fail-open is never silent (ERROR log). A non-refusal 4xx is not retried.

import { GovernanceAPIError, GovernanceBlockedError } from "@openbox-ai/openbox-sdk-ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildScriptedAgent, humanTurn, isToolStart, makeScriptedCore, middlewareCause } from "./fakes.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("outages and request errors at the tool gate", () => {
  it("a slow Core that answers within timeoutSeconds is enforced on the first attempt (no fail-open)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const core = makeScriptedCore({
      evaluate: (body) =>
        isToolStart(body)
          ? { delayMs: 600, body: { verdict: "block", reason: "slow but in time" } }
          : { body: { verdict: "allow" } }
    });
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, {
      onApiError: "fail_open",
      timeoutSeconds: 1
    });

    const error = middlewareCause(await agent.invoke(humanTurn("use tool")).catch((e: unknown) => e));

    expect(error).toBeInstanceOf(GovernanceBlockedError);
    expect(core.evaluates.filter((b) => isToolStart(b))).toHaveLength(1);
    expect(toolRuns()).toBe(0);
    expect(errors).not.toHaveBeenCalled();
    await openbox.close();
  });

  it("a tool gate that times out uses the whole timeout once, then fail_open runs the tool and logs an ERROR", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const core = makeScriptedCore({
      evaluate: (body) => (isToolStart(body) ? { hang: true } : { body: { verdict: "allow" } })
    });
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, {
      onApiError: "fail_open",
      timeoutSeconds: 0.5
    });

    const result = await agent.invoke(humanTurn("use tool"));

    expect(result.messages.at(-1)?.content).toBe("done");
    expect(core.evaluates.filter((b) => isToolStart(b))).toHaveLength(1); // no budget left to retry
    expect(toolRuns()).toBe(1);
    const logged = errors.mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("action allowed without policy evaluation (fail_open)");
    expect(logged).toContain("TimeoutError");
    await openbox.close();
  });

  it("a fast 5xx at the tool gate is retried with the budget it left; the retry is enforced", async () => {
    let resets = 0;
    const core = makeScriptedCore({
      evaluate: (body) => {
        if (isToolStart(body) && resets === 0) {
          resets += 1;
          return { status: 503, body: { code: 503, message: "upstream reset" } };
        }
        return { body: { verdict: "allow" } };
      }
    });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, { onApiError: "fail_closed" });

    await agent.invoke(humanTurn("use tool"));

    expect(core.evaluates.filter((b) => isToolStart(b))).toHaveLength(2);
    expect(toolRuns()).toBe(1);
    await openbox.close();
  });

  it("the same timeout under fail_closed uses the whole timeout once, then blocks: the tool runs 0 times", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const core = makeScriptedCore({
      evaluate: (body) => (isToolStart(body) ? { hang: true } : { body: { verdict: "allow" } })
    });
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, {
      onApiError: "fail_closed",
      timeoutSeconds: 0.5
    });

    const started = performance.now();
    const error = middlewareCause(await agent.invoke(humanTurn("use tool")).catch((e: unknown) => e));

    expect(error).toBeInstanceOf(GovernanceAPIError);
    // The reason names the timeout, so a wrapper can tell it from other outages.
    expect((error as Error).message).toMatch(/^Governance API unreachable: TimeoutError/);
    expect(performance.now() - started).toBeGreaterThanOrEqual(450);
    expect(core.evaluates.filter((b) => isToolStart(b))).toHaveLength(1);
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
