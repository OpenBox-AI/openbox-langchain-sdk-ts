// REQUIRE_APPROVAL through the real runtime (client -> ApprovalPoller ->
// CoreAdapter) over a scripted Core: the wait lasts as long as the approval
// itself, a caller limit fails closed, approve runs the tool once, reject
// throws, a caller abort ends the wait — and the tool body never runs unless
// the approval was granted to a caller that is still waiting.

import {
  ApprovalExpiredError,
  ApprovalRejectedError,
  ApprovalTimeoutError
} from "@openbox-ai/openbox-sdk-ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_APPROVAL_MAX_WAIT_MS } from "../src/middleware/index.js";
import {
  buildScriptedAgent,
  humanTurn,
  isToolStart,
  makeScriptedCore,
  middlewareCause,
  toolEveryRunModel,
  type CoreAnswer
} from "./fakes.js";

const MINUTE = 60_000;
const at = (ms: number): string => new Date(ms).toISOString();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Core: the tool start needs approval (expiring at `expiresAt()`); everything else is allowed. */
function approvalCore(expiresAt: () => string, approval: (poll: number) => CoreAnswer) {
  return makeScriptedCore({
    evaluate: (body) =>
      isToolStart(body)
        ? {
            body: {
              verdict: "require_approval",
              reason: "needs a reviewer",
              approval_expiration_time: expiresAt()
            }
          }
        : { body: { verdict: "allow" } },
    approval
  });
}

const pending = (expiresAt: string): CoreAnswer => ({
  body: { action: "require-approval", approval_expiration_time: expiresAt }
});

afterEach(() => {
  vi.useRealTimers();
});

describe("approval wait through the LangChain middleware", () => {
  it("keeps waiting past the old 60 min default while pending, until Core's expiry; then fails closed as expired", async () => {
    // Only the clocks are fake: each poll moves them 10 min, so the 90 min
    // approval lifetime passes in a few real milliseconds.
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const t0 = Date.now();
    const expiry = at(t0 + 90 * MINUTE);
    const core = approvalCore(
      () => expiry,
      () => {
        vi.advanceTimersByTime(10 * MINUTE);
        return pending(expiry);
      }
    );
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core);

    const error = middlewareCause(await agent.invoke(humanTurn("hello")).catch((e: unknown) => e));

    expect(error).toBeInstanceOf(ApprovalExpiredError);
    expect(Date.now() - t0).toBeGreaterThan(DEFAULT_APPROVAL_MAX_WAIT_MS);
    expect(core.approvalPolls).toBeGreaterThanOrEqual(9);
    expect(toolRuns()).toBe(0);
    await openbox.close();
  });

  it("approve after a long pending wait -> the tool runs exactly once", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const t0 = Date.now();
    const expiry = at(t0 + 90 * MINUTE);
    const core = approvalCore(
      () => expiry,
      (poll) => {
        vi.advanceTimersByTime(10 * MINUTE);
        return poll < 8 ? pending(expiry) : { body: { action: "allow" } };
      }
    );
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core);

    const result = await agent.invoke(humanTurn("hello"));

    expect(result.messages.at(-1)?.content).toBe("done");
    expect(core.approvalPolls).toBe(8);
    expect(toolRuns()).toBe(1);
    await openbox.close();
  });

  it("reject -> throws ApprovalRejectedError and the tool never runs", async () => {
    const core = approvalCore(
      () => at(Date.now() + 30 * MINUTE),
      (poll) => (poll < 3 ? pending(at(Date.now() + 30 * MINUTE)) : { body: { action: "block", reason: "rejected by reviewer" } })
    );
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core);

    const error = middlewareCause(await agent.invoke(humanTurn("hello")).catch((e: unknown) => e));

    expect(error).toBeInstanceOf(ApprovalRejectedError);
    expect((error as Error).message).toContain("rejected by reviewer");
    expect(toolRuns()).toBe(0);
    await openbox.close();
  });

  it("Core reports no expiry -> the finite fallback fails closed after DEFAULT_APPROVAL_MAX_WAIT_MS, the tool runs 0 times", async () => {
    // Only the clocks are fake: each poll moves them 10 min. A base SDK that
    // ignores the fallback would poll on; after 12 polls (2 h) Core stops
    // answering, so that wait ends on the poll-failure ceiling instead
    // (maxWaitMs null) and this test fails rather than hangs.
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    const t0 = performance.now();
    const core = makeScriptedCore({
      evaluate: (body) =>
        isToolStart(body) ? { body: { verdict: "require_approval", reason: "needs a reviewer" } } : { body: { verdict: "allow" } },
      approval: (poll) => {
        if (poll > 12) return { status: 503 };
        vi.advanceTimersByTime(10 * MINUTE);
        return { body: { action: "require-approval" } };
      }
    });
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core);

    const error = middlewareCause(await agent.invoke(humanTurn("hello")).catch((e: unknown) => e));

    expect(error).toBeInstanceOf(ApprovalTimeoutError);
    expect((error as ApprovalTimeoutError).maxWaitMs).toBe(DEFAULT_APPROVAL_MAX_WAIT_MS);
    expect(performance.now() - t0).toBeGreaterThanOrEqual(DEFAULT_APPROVAL_MAX_WAIT_MS);
    expect(core.approvalPolls).toBe(6);
    expect(toolRuns()).toBe(0);
    await openbox.close();
  });

  it("the caller's own limit is reached -> fails closed with ApprovalTimeoutError, the tool runs 0 times", async () => {
    const expiry = at(Date.now() + 30 * MINUTE);
    const core = approvalCore(() => expiry, () => pending(expiry));
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, { approvalMaxWaitMs: 40 });

    const error = middlewareCause(await agent.invoke(humanTurn("hello")).catch((e: unknown) => e));

    expect(error).toBeInstanceOf(ApprovalTimeoutError);
    expect((error as Error).message).toContain("still pending on the OpenBox platform");
    expect(core.approvalPolls).toBeGreaterThan(0);
    expect(toolRuns()).toBe(0);
    await openbox.close();
  });
});

describe("a caller abort ends the approval wait", () => {
  /** Core: the tool start needs approval (2 h); polls stay pending until `approve()`. */
  function approveLaterCore() {
    let approved = false;
    const expiry = at(Date.now() + 120 * MINUTE);
    const core = approvalCore(
      () => expiry,
      () => (approved ? { body: { action: "allow" } } : pending(expiry))
    );
    return { core, approve: () => (approved = true) };
  }

  it("an abort during the wait stops polling; a later approval runs the tool 0 times", async () => {
    const { core, approve } = approveLaterCore();
    const { agent, openbox, toolRuns } = await buildScriptedAgent(core, { approvalPollIntervalMs: 5 });

    const error = await agent
      .invoke(humanTurn("hello"), { signal: AbortSignal.timeout(50) })
      .catch((e: unknown) => e);
    const pollsAtAbort = core.approvalPolls;
    await sleep(100);
    approve(); // a reviewer approves after the caller has gone
    await sleep(50);

    expect((error as Error).name).toBe("TimeoutError");
    expect(pollsAtAbort).toBeGreaterThan(0);
    expect(core.approvalPolls).toBe(pollsAtAbort);
    expect(toolRuns()).toBe(0);
    await openbox.close();
  });

  it("abort, then a retry that is approved: the tool runs exactly once", async () => {
    const { core, approve } = approveLaterCore();
    const { agent, openbox, toolRuns } = await buildScriptedAgent(
      core,
      { approvalPollIntervalMs: 5 },
      toolEveryRunModel()
    );

    await agent.invoke(humanTurn("pay invoice 42"), { signal: AbortSignal.timeout(50) }).catch(() => undefined);
    const retry = agent.invoke(humanTurn("pay invoice 42"));
    await sleep(50);
    approve(); // the reviewer approves every pending request, the abandoned one too
    const result = await retry;
    await sleep(50);

    expect(result.messages.at(-1)?.content).toBe("done");
    expect(core.evaluates.filter((b) => isToolStart(b))).toHaveLength(2);
    expect(toolRuns()).toBe(1);
    await openbox.close();
  });
});
