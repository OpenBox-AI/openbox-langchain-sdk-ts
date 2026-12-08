import { ApprovalPoller } from "@openbox-ai/openbox-sdk-ts/approvals";
import { OpenBoxClient } from "@openbox-ai/openbox-sdk-ts/client";
import { FakeCore } from "@openbox-ai/openbox-sdk-ts/conformance";
import { describe, expect, it } from "vitest";

import { DEFAULT_APPROVAL_MAX_WAIT_MS } from "../src/middleware/options.js";
import { resolveApprovalWait } from "../src/middleware/runtime-builder.js";

describe("resolveApprovalWait (the approval's own expiry is the default bound)", () => {
  it("sets no client limit by default; the finite default is only the no-expiry fallback", () => {
    expect(resolveApprovalWait({}, null)).toEqual({
      maxWaitMs: null,
      fallbackMaxWaitMs: DEFAULT_APPROVAL_MAX_WAIT_MS
    });
    expect(DEFAULT_APPROVAL_MAX_WAIT_MS).toBeGreaterThan(0);
    expect(Number.isFinite(DEFAULT_APPROVAL_MAX_WAIT_MS)).toBe(true);
  });

  it("honors an explicit null opt-out (no client limit, no fallback)", () => {
    expect(resolveApprovalWait({ approvalMaxWaitMs: null }, 5000)).toEqual({
      maxWaitMs: null,
      fallbackMaxWaitMs: null
    });
  });

  it("prefers an explicit option value as a hard client limit", () => {
    expect(resolveApprovalWait({ approvalMaxWaitMs: 1234 }, 5000)).toEqual({
      maxWaitMs: 1234,
      fallbackMaxWaitMs: null
    });
  });

  it("uses a config value as a hard client limit when set", () => {
    expect(resolveApprovalWait({}, 5000)).toEqual({ maxWaitMs: 5000, fallbackMaxWaitMs: null });
  });
});

describe("ApprovalPoller with a finite wait terminates (does not hang)", () => {
  it("rejects rather than polling forever when Core never approves", async () => {
    const core = new FakeCore();
    core.failAllApprovals("core unreachable");
    const client = new OpenBoxClient("https://core.test", "obx_test_key", {
      fetchImpl: core.fetchImpl
    });
    const poller = new ApprovalPoller(client, { pollIntervalMs: 1, maxWaitMs: 40 });

    await expect(
      poller.waitForDecision("wf-1", "run-1", "act-1")
    ).rejects.toThrow();
  });
});
