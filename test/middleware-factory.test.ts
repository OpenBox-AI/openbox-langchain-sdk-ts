import { OpenBoxConfigError } from "@openbox-ai/openbox-sdk-ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createOpenBoxLangChainMiddleware,
  type OpenBoxLangChainMiddlewareBundle
} from "../src/middleware/index.js";
import { makeFakeCoreRuntime } from "./fakes.js";

const cleanups: OpenBoxLangChainMiddlewareBundle[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.close();
});

describe("createOpenBoxLangChainMiddleware factory", () => {
  it("preserves an injected runtime and skips rebuilding one", async () => {
    const { runtime } = makeFakeCoreRuntime();
    const openbox = await createOpenBoxLangChainMiddleware({
      runtime,
      installInstrumentation: false
    });
    cleanups.push(openbox);
    expect(openbox.runtime).toBe(runtime);
  });

  it("has an idempotent close()", async () => {
    const { runtime } = makeFakeCoreRuntime();
    const openbox = await createOpenBoxLangChainMiddleware({
      runtime,
      installInstrumentation: false
    });
    await expect(openbox.close()).resolves.toBeUndefined();
    await expect(openbox.close()).resolves.toBeUndefined();
  });

  it("is collision-safe: a second factory on a different runtime gets instrumentation:null with a diagnostic", async () => {
    const first = await createOpenBoxLangChainMiddleware({
      runtime: makeFakeCoreRuntime().runtime
      // installInstrumentation defaults ON
    });
    cleanups.push(first);
    expect(first.instrumentation).not.toBeNull();

    const warn = vi.fn();
    const second = await createOpenBoxLangChainMiddleware({
      runtime: makeFakeCoreRuntime().runtime,
      logger: { warn }
    });
    cleanups.push(second);

    // Governance still enforced, but no instrumentation for the second agent.
    expect(second.instrumentation).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    // And it still returns a working, valid close().
    await expect(second.close()).resolves.toBeUndefined();
  });

  it("always validates the API key against Core before returning", async () => {
    const { runtime } = makeFakeCoreRuntime();
    const spy = vi.spyOn(runtime.client, "validateApiKey");
    const openbox = await createOpenBoxLangChainMiddleware({
      runtime,
      installInstrumentation: false
    });
    cleanups.push(openbox);
    expect(spy).toHaveBeenCalledOnce();
  });

  it("fails creation when Core rejects the API key", async () => {
    const { runtime } = makeFakeCoreRuntime();
    vi.spyOn(runtime.client, "validateApiKey").mockRejectedValue(new Error("Invalid API key"));
    await expect(
      createOpenBoxLangChainMiddleware({ runtime, installInstrumentation: false })
    ).rejects.toThrow("Invalid API key");
  });
});

describe("approval wait options are validated at construction", () => {
  const invalid: [string, Record<string, unknown>][] = [
    ["approvalMaxWaitMs NaN (an unset env var through Number())", { approvalMaxWaitMs: Number(undefined) }],
    ["approvalMaxWaitMs Infinity", { approvalMaxWaitMs: Number.POSITIVE_INFINITY }],
    ["approvalMaxWaitMs 0", { approvalMaxWaitMs: 0 }],
    ["approvalMaxWaitMs negative", { approvalMaxWaitMs: -1 }],
    ["approvalMaxWaitMs a string", { approvalMaxWaitMs: "60000" }],
    ["approvalPollIntervalMs NaN", { approvalPollIntervalMs: Number.NaN }],
    ["approvalPollIntervalMs Infinity", { approvalPollIntervalMs: Number.POSITIVE_INFINITY }],
    ["approvalPollIntervalMs 0", { approvalPollIntervalMs: 0 }],
    ["approvalPollIntervalMs negative", { approvalPollIntervalMs: -5 }],
    ["approvalPollIntervalMs null", { approvalPollIntervalMs: null }]
  ];

  for (const [name, bad] of invalid) {
    it(`rejects ${name} before any request`, async () => {
      const fetchImpl = vi.fn<typeof fetch>();
      const option = Object.keys(bad)[0] ?? "";
      const create = createOpenBoxLangChainMiddleware({
        apiUrl: "https://core.test",
        apiKey: "obx_test_key",
        fetchImpl,
        installInstrumentation: false,
        ...(bad as object)
      });
      await expect(create).rejects.toBeInstanceOf(OpenBoxConfigError);
      await expect(create).rejects.toThrow(new RegExp(`^${option} must be a positive finite number`));
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  }

  it("accepts approvalMaxWaitMs null and positive finite values", async () => {
    for (const ok of [{ approvalMaxWaitMs: null }, { approvalMaxWaitMs: 1 }, { approvalPollIntervalMs: 250 }]) {
      const { runtime } = makeFakeCoreRuntime();
      const create = createOpenBoxLangChainMiddleware({
        runtime,
        installInstrumentation: false,
        ...ok
      });
      await expect(create).resolves.toMatchObject({ runtime });
      cleanups.push(await create);
    }
  });
});
