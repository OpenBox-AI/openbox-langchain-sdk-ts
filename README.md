# openbox-langchain-governance

OpenBox governance + observability for [LangChain](https://www.langchain.com/) JS/TS
agents. A thin adapter over the base SDK
[`@openbox-ai/openbox-sdk-ts`](https://www.npmjs.com/package/@openbox-ai/openbox-sdk-ts),
mirroring the architecture and wire behavior of `openbox-langchain-sdk-python`.

> **Status:** active development; APIs may still change.

## Two governance surfaces

This package exposes **two independent** integration points. They are not
interchangeable:

| Surface | Import | Role |
|---|---|---|
| **Create-agent middleware** | `openbox-langchain-governance/middleware` | **Enforcement** — blocks model/tool calls that fail governance (fail-closed, throws before the wrapped call). This is the only surface that enforces. |
| **Core callback handler** | `openbox-langchain-governance` | **Observability only** — emits lifecycle telemetry and correlates spans. It **never** blocks execution and must not be relied on as a governance gate. |

The split is deliberate: LangChain JS callback rejection does not reliably abort
execution, so only the middleware can guarantee enforcement.

## Install

```bash
npm install openbox-langchain-governance @openbox-ai/openbox-sdk-ts @langchain/core
# For the enforcing middleware surface you also need the agent framework:
npm install langchain
```

`langchain` is an optional peer dependency — the root/callback surface only needs
`@langchain/core`; the `/middleware` subpath needs the full `langchain` package.

## Quickstart (enforcing middleware)

```ts
import { createAgent } from "langchain";
import { createOpenBoxLangChainMiddleware } from "openbox-langchain-governance/middleware";

const openbox = await createOpenBoxLangChainMiddleware({
  apiUrl: process.env.OPENBOX_API_URL,
  apiKey: process.env.OPENBOX_API_KEY,
  agentName: "content-builder"
});

const agent = createAgent({
  model,
  tools,
  middleware: [openbox.middleware]
});

try {
  const result = await agent.invoke({ messages: [/* ... */] });
} finally {
  // Drains in-flight sync-fs completed-hook telemetry (flush()), then shuts
  // down instrumentation + runtime. Always await it.
  await openbox.close();
}
```

## Observability-only callback

```ts
import { OpenBoxLangChainCoreCallbackHandler } from "openbox-langchain-governance";

const handler = new OpenBoxLangChainCoreCallbackHandler({ runtime, /* ... */ });
await agent.invoke(input, { callbacks: [handler] });
```

> The callback surface produces telemetry and span correlation only. To enforce
> governance you must use the middleware.

## Span correlation

The middleware runs each model and tool call inside an OpenBox activity scope
(AsyncLocalStorage) with a trace-map fallback, so HTTP/DB/file spans captured by
base instrumentation resolve to the enclosing LLM/tool activity. This is the
primary, supported correlation path. The callback surface offers a best-effort
correlation seam only.

File instrumentation covers `fs.promises.readFile`/`writeFile` (async,
preflight-blockable) and `readFileSync`/`writeFileSync`/`mkdirSync` (sync,
completed-hook telemetry only — a sync API cannot block before the op runs).
`instrumentation.fileEnabled: false` disables both. Because the sync wrapper
fires its telemetry after returning, `await openbox.close()` (which drains via
`flush()`) so the last fs event is durable.

## Runnable example

A fully offline smoke example (fake model, fake tool, fake Core — no network, no
secrets) lives in [`examples/content-builder-agent`](examples/content-builder-agent/run-smoke-agent.ts):

```bash
npm run build && npm run example:smoke
```

## Approvals and the errors they throw

When Core answers `REQUIRE_APPROVAL`, the guarded model or tool call waits for a
reviewer on the OpenBox platform. It runs only if a reviewer approves while this
process is still waiting. The wait lasts as long as the approval itself (the
rule's approval timeout, which Core reports as `approval_expiration_time`)
unless you set `approvalMaxWaitMs`. Core's approval timeout has no upper bound and
a poll may move it later, so without `approvalMaxWaitMs` there is no absolute
ceiling on the wait.

| Outcome | What happens |
| --- | --- |
| Approved | The call runs once. |
| Rejected | `ApprovalRejectedError`. The call never ran. |
| Expired (nobody decided in time) | `ApprovalExpiredError`. The call never ran. |
| You abort `invoke()` (its `signal`) | The wait stops and `invoke()` rejects with your signal's abort error. The call never runs, even if a reviewer approves later. |
| A client-side limit ran out (below) | `ApprovalTimeoutError`. The call never ran; the approval may still be pending on the platform. |

`ApprovalTimeoutError` has three causes:

- Your `approvalMaxWaitMs` ran out.
- Core reported no expiry and `DEFAULT_APPROVAL_MAX_WAIT_MS` (60 min) passed.
  `approvalMaxWaitMs: null` removes this limit too.
- Core could not be read for 60 polls in a row (about 5 min at the default 5 s
  interval).

These errors come from `@openbox-ai/openbox-sdk-ts`. They extend `OpenBoxError`,
**not** `GovernanceHaltError`: `GovernanceHaltError` means a HALT verdict only.

### Catching them

The middleware rethrows the SDK error unchanged. What `invoke()` throws depends
on the gate:

- **Model and tool gates:** LangChain's `createAgent` wraps the error in a
  `MiddlewareError` that keeps the same `name` and `message` and puts the
  original on `cause`. Each other middleware whose `wrapModelCall` or
  `wrapToolCall` wraps ours adds one more layer.
- **The `beforeAgent` gates** (the user's prompt, and the pre-screen of the
  first model call): not wrapped. `invoke()` throws the SDK error itself.

So walk the whole `cause` chain and match on `name`:

```ts
const APPROVAL_ERRORS = new Set(["ApprovalRejectedError", "ApprovalExpiredError", "ApprovalTimeoutError"]);

/** The OpenBox approval error behind `error`, however many layers wrap it, or null. */
function approvalError(error: unknown): Error | null {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (APPROVAL_ERRORS.has(e.name)) return e;
  }
  return null;
}

try {
  await agent.invoke({ messages: [/* ... */] });
} catch (error) {
  switch (approvalError(error)?.name) {
    case "ApprovalRejectedError":
      // A reviewer rejected the request; the call did not run.
      break;
    case "ApprovalExpiredError":
      // The approval expired before anyone decided; the call did not run.
      break;
    case "ApprovalTimeoutError":
      // This process stopped waiting; the approval may still be pending on the platform.
      break;
    default:
      // A BLOCK or HALT verdict (GovernanceBlockedError, GovernanceHaltError), an abort, or anything else.
      throw error;
  }
}
```

Match on `name`, not `instanceof`. The name survives every wrapping layer, and it
still matches when your app resolves a different copy of
`@openbox-ai/openbox-sdk-ts` than this package does. If you minify your server
bundle, keep class names (for example esbuild's `keepNames`).

### Retry middleware

List `openBox.middleware` before any retry middleware (for example
`toolRetryMiddleware`) in `middleware: [...]`. The first entry wraps the ones
after it, so the retry runs inside the gate. OpenBox's decision is never retried,
and a retry re-runs only the call itself under the approval already granted.

Listed after a retry middleware, the decision is retried instead:

- A rejected approval is submitted to reviewers again, once per retry.
- With the default `onFailure: "continue"`, the error becomes a tool message, so
  `invoke()` does not throw at all.

## Configuration

Environment prefix `OPENBOX_LANGCHAIN_*` layered over global `OPENBOX_*`. See the
base SDK for the full config surface. On-API-error posture defaults to
`fail_open`; set `onApiError: "fail_closed"` for destructive agents.

### Agent identity verification (OpenBox DID, Okta AI Agent, or Keycloak workload)

`createOpenBoxLangChainMiddleware`/`buildMiddlewareRuntime` forward the tagged
identity configuration straight to the base SDK's `OpenBoxClient.fromConfig` —
this package never mints a signature, assertion, or token itself. One runtime and
one client (one token cache) serve startup validation, every gate, approval
polling, HTTP/DB/file hooks, and completion telemetry.

**Keycloak workload identity (IAM v3, `keycloak_workload`):**

```ts
const openbox = await createOpenBoxLangChainMiddleware({
  apiUrl: process.env.OPENBOX_API_URL,
  apiKey: process.env.OPENBOX_API_KEY,
  identityMethod: "keycloak_workload", // recommended: a missing key is then an error
  workloadPrivateKey: process.env.OPENBOX_WORKLOAD_PRIVATE_KEY, // PKCS8 PEM RSA, keep in a secret store
  onApiError: "fail_closed"
});
// Supply openbox.middleware to createAgent; at shutdown:
await openbox.close();
```

The key may also come from `OPENBOX_LANGCHAIN_WORKLOAD_PRIVATE_KEY` (wins) or
`OPENBOX_WORKLOAD_PRIVATE_KEY`, and the method from
`OPENBOX_LANGCHAIN_AGENT_IDENTITY_METHOD` / `OPENBOX_AGENT_IDENTITY_METHOD`. A blank
env var (empty or whitespace-only) counts as unset, so an empty
`OPENBOX_LANGCHAIN_WORKLOAD_PRIVATE_KEY=` falls through to the global key instead of
shadowing it. Core supplies every other workload value. The base SDK fixes the client to `/api/v3/*`
before its first request, renews the short-lived workload token itself, and never
falls back to v1/v2 or API-key-only requests: an authentication or token-acquisition
failure at an enforcing gate throws before the model/tool handler runs — even under
`fail_open`. Best-effort completion/callback telemetry may log a sanitized send
failure but never reopens a gate. An Okta-sourced agent moved to workload
authentication may keep `oktaAgentPrivateKey` as the key only together with
`identityMethod: "keycloak_workload"`. Candidate proofs go through
`openbox.runtime.client.proveWorkloadIdentityTransition(...)`.

**OpenBox DID (v1, default):**

```ts
const openbox = await createOpenBoxLangChainMiddleware({
  apiUrl: process.env.OPENBOX_API_URL,
  apiKey: process.env.OPENBOX_API_KEY,
  agentDid: process.env.OPENBOX_AGENT_DID,
  agentPrivateKey: process.env.OPENBOX_AGENT_PRIVATE_KEY
});
```

**Okta AI Agent (v2):**

```ts
const openbox = await createOpenBoxLangChainMiddleware({
  apiUrl: process.env.OPENBOX_API_URL,
  apiKey: process.env.OPENBOX_API_KEY,
  agentId: process.env.OPENBOX_AGENT_ID,
  organizationId: process.env.OPENBOX_ORGANIZATION_ID,
  deploymentId: process.env.OPENBOX_DEPLOYMENT_ID,
  agentProofAudience: process.env.OPENBOX_AGENT_PROOF_AUDIENCE,
  oktaAgentId: process.env.OPENBOX_OKTA_AGENT_ID,
  oktaAgentKeyId: process.env.OPENBOX_OKTA_AGENT_KEY_ID,
  oktaAgentPrivateKey: process.env.OPENBOX_OKTA_AGENT_PRIVATE_KEY, // PKCS8 PEM, keep in a secret store
  oktaAgentAlgorithm: "RS256"
});
```

Every field above may also be set via the corresponding `OPENBOX_LANGCHAIN_*` or
global `OPENBOX_*` environment variable (framework-prefixed wins), matching the
existing config-layering precedence. `agentDid`/`agentPrivateKey`, the Okta
fields, and `workloadPrivateKey` are mutually exclusive — the base SDK rejects
combining them before any request. An agent using `okta_ai_agent`
automatically calls Core's `/api/v2/*` routes (a key-only configuration uses Core's
v2 identity bootstrap); the SDK never retries a v2 auth failure against v1.

**Injected runtime.** When you pass `runtime`, it wins: the identity/config options
are ignored (no second client is built and no credentials are merged into it), and
`close()` closes that runtime and its client — coordinate shutdown if you share it.

## License

MIT
