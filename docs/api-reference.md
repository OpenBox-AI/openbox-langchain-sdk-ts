# API reference

Two entry points. The root is import-light (`@langchain/core` only); the full
`langchain` framework loads only behind `./middleware`.

## `@openbox-ai/openbox-langchain-sdk` (root — observability + shared helpers)

### SDK identity
- `SDK_VERSION`, `SDK_PACKAGE_VERSION` — this package's version (the version
  component of the `X-OpenBox-SDK-Version` header).
- `SDK_ENGINE` (`"langchain"`), `SDK_LANGUAGE` (`"typescript"`).

### Observability callback
- `OpenBoxLangChainCoreCallbackHandler` — a `@langchain/core` `BaseCallbackHandler`
  that emits tool/LLM lifecycle telemetry and a span-correlation seam. Never
  blocks. Construct with `OpenBoxLangChainCoreCallbackOptions` (`runtime`,
  `bridge`, `workflowId`, `runId`, `workflowType`, optional send flags,
  `toolTypeResolver`, `preScreenResponse`/`preScreenActivityId`, `recordLessOk`,
  `registerTrace`/`unregisterTrace`, `logger`).

### ActivityBridge
- `ActivityBridge` — per-installation ownership tracking + verdict stashing +
  run-id aliasing for the callback surface. Types: `ActivityRecord`, `EventType`
  (`"tool_start" | "tool_complete" | "llm_start" | "llm_complete"`),
  `ToolRecordMetadata`.

### Lifecycle helpers (pure)
- Event builders: `buildActivityStarted`, `buildActivityCompleted`,
  `buildWorkflowStarted`, `buildWorkflowCompleted`, `buildWorkflowFailed`,
  `buildSignalReceived`, `mergeSessionExtra` — wrap the base factories and inject
  `session_id` / `agent_name` as snake_case wire keys.
- `enrichActivityInput`, `extractResponseMetadata`.
- `extractHumanTurnPrompt`, `coerceRedactedText`, `buildRedactedUserMessage`.
- `evaluateLifecycleTelemetryOnly(runtime, event, { logger? })` — the
  non-enforcing send used by every completion/observer event. Returns the
  `EvaluationResult`, or `null` on an evaluate-level failure. Never enforces.

## `@openbox-ai/openbox-langchain-sdk/middleware` (enforcement)

- `createOpenBoxLangChainMiddleware(options): Promise<OpenBoxLangChainMiddlewareBundle>`
  — builds the runtime, validates the API key against Core (always — for v3 this
  also acquires the first workload token, so a bad key or unusable identity fails
  here), installs base instrumentation (collision-safe), and returns
  `{ middleware, runtime, instrumentation, close() }`.
  Pass `middleware` to `createAgent({ middleware: [...] })`; `await close()` when
  done. `close()` drains in-flight sync-fs completed-hook telemetry
  (`instrumentation.flush()`) before shutting down instrumentation and the
  runtime, so the last synchronous `readFileSync`/`writeFileSync`/`mkdirSync`
  event is not dropped — always `await` it.
- `OpenBoxLangChainMiddlewareOptions` — `apiUrl`, `apiKey`, `agentName`,
  `agentDid`, `agentPrivateKey`, `onApiError` (default `fail_open`),
  `timeoutSeconds`, `envPrefix` (default `OPENBOX_LANGCHAIN`), `sessionId`,
  `taskQueue` (default `langchain`), the `send*Event` flags (all default true —
  each also gates its enforcement + redaction), `skipToolTypes`,
  `approvalPollIntervalMs` (default 5000), `approvalMaxWaitMs` (`undefined` →
  wait until Core approves, rejects or expires the approval, with
  `DEFAULT_APPROVAL_MAX_WAIT_MS` only when Core reports no expiry; a number → a
  hard limit that fails closed with `ApprovalTimeoutError`; `null` → no client
  limit and no fallback; both must be positive finite numbers, anything else
  throws `OpenBoxConfigError` when the middleware is created),
  `installInstrumentation` (default true),
  `instrumentationStrict`, `databases`, `runtime`
  (inject a pre-built one), `logger`, `fetchImpl` (injectable fetch for tests).
  - **Agent identity (v1/v2/v3)**: `identityMethod` (the base SDK's
    `AgentIdentityMethod`: explicit `"openbox_did"` | `"okta_ai_agent"` |
    `"keycloak_workload"` override — never `"legacy_unsigned"`, which is inferred
    only); `workloadPrivateKey` (IAM v3 `keycloak_workload`: PKCS8 PEM RSA key of
    the agent's active Keycloak service account, `OPENBOX_LANGCHAIN_WORKLOAD_PRIVATE_KEY`
    → `OPENBOX_WORKLOAD_PRIVATE_KEY`, never logged); and the v2 (`okta_ai_agent`) fields `agentId`, `organizationId`,
    `deploymentId`, `agentProofAudience`, `oktaAgentId`, `oktaAgentKeyId`,
    `oktaAgentPrivateKey` (PKCS8 PEM, never logged), `oktaAgentAlgorithm`
    (`"RS256"` only). All forwarded unchanged to
    `@openbox-ai/openbox-sdk-ts/config`'s `OpenBoxConfig.resolve()` — this
    package validates nothing about them and never constructs the
    `X-OpenBox-Agent-Assertion` header or workload token itself. The DID, Okta,
    and workload inputs are mutually exclusive; the base SDK rejects combining
    them before any request.
  - `runtime`: an injected runtime wins over every identity/config option (no
    second client, no merged credentials); `close()` closes it and its client.
- `DEFAULT_APPROVAL_MAX_WAIT_MS` — the fallback client-side approval wait, applied
  only when `approvalMaxWaitMs` is unset and Core reported no
  `approval_expiration_time`. Otherwise an approval wait lasts until Core
  approves, rejects or expires it.
- `openBoxStateSchema` — the graph-state schema the middleware contributes;
  types `ObTurn`, `PreScreenSummary`.

See [governance-model.md](./governance-model.md) for the enforce-vs-telemetry
matrix, the single-active-runtime constraint, and fail-open/closed guidance.
