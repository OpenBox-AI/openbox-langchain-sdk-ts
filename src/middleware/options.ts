// Options for `createOpenBoxLangChainMiddleware` and their resolved form.

import type { Logger } from "../lifecycle-telemetry.js";
import { OpenBoxConfigError, type AgentIdentityMethod } from "@openbox-ai/openbox-sdk-ts";
import type { OnApiError } from "@openbox-ai/openbox-sdk-ts/config";
import type { DatabaseDriverName } from "@openbox-ai/openbox-sdk-ts/instrumentation";
import type { OpenBoxRuntime } from "@openbox-ai/openbox-sdk-ts/runtime";

/**
 * Fallback client-side approval wait, used only when `approvalMaxWaitMs` is
 * unset AND Core reported no `approval_expiration_time`. Normally the wait
 * lasts exactly as long as the approval itself (Core's expiry, from the rule's
 * approval timeout, which has no maximum), so a long-lived approval is never
 * cut short. Pass `approvalMaxWaitMs: null` to drop this fallback too.
 */
export const DEFAULT_APPROVAL_MAX_WAIT_MS = 60 * 60 * 1000;

export interface OpenBoxLangChainMiddlewareOptions {
  // ── identity / config ──
  apiUrl?: string;
  apiKey?: string;
  agentName?: string;
  agentDid?: string;
  agentPrivateKey?: string;
  /**
   * Explicit verification method override — the base SDK's own
   * `AgentIdentityMethod` (`"openbox_did"`, `"okta_ai_agent"`, or
   * `"keycloak_workload"`). Never `"legacy_unsigned"` — that remains an
   * inferred-only compatibility classification the base SDK selects when no
   * identity proof is configured (contract §1). Recommended for deployments:
   * with an explicit method, a missing key is an error rather than a
   * silently unconfigured legacy client.
   */
  identityMethod?: AgentIdentityMethod;
  // ── v2 (okta_ai_agent) identity — mutually exclusive with agentDid/agentPrivateKey.
  // Forwarded to the base SDK unchanged; this package never mints, validates,
  // or inspects the assertion itself (proposal §13.2/§13.7).
  /** OpenBox agent UUID (also signed as `obx_agent_id`). */
  agentId?: string;
  /** OpenBox organization UUID (also signed as `obx_organization_id`). */
  organizationId?: string;
  /** Stable deployment identifier (also signed as `obx_deployment_id`). */
  deploymentId?: string;
  /** Deployment-scoped audience `urn:openbox:<deployment-id>:core`. */
  agentProofAudience?: string;
  /** The linked Okta AI Agent's external ID (signed as `iss`/`sub`). */
  oktaAgentId?: string;
  /** The selected public credential's `kid`. */
  oktaAgentKeyId?: string;
  /** PKCS8 PEM RSA private key (>= 2048-bit). Never logged. */
  oktaAgentPrivateKey?: string;
  /** Allowlisted at `"RS256"` only for this release. */
  oktaAgentAlgorithm?: string;
  // ── IAM v3 (keycloak_workload) — forwarded to the base SDK unchanged.
  /**
   * PKCS8 PEM RSA private key of the agent's active Keycloak service account
   * (`OPENBOX_LANGCHAIN_WORKLOAD_PRIVATE_KEY`, then `OPENBOX_WORKLOAD_PRIVATE_KEY`).
   * Selects `keycloak_workload`: every Core request goes to `/api/v3/*` with the
   * API key plus a short-lived workload token the base SDK acquires and renews.
   * Never logged. Core supplies all other workload metadata.
   */
  workloadPrivateKey?: string | null;
  onApiError?: OnApiError;
  timeoutSeconds?: number;
  /** Env-var prefix layered over the global `OPENBOX_*` set. */
  envPrefix?: string;

  // ── event/wire options (NOT config inputs) ──
  sessionId?: string;
  taskQueue?: string;

  // ── send flags (each also gates its enforcement + redaction) ──
  sendChainStartEvent?: boolean;
  sendChainEndEvent?: boolean;
  sendLlmStartEvent?: boolean;
  sendLlmEndEvent?: boolean;
  sendToolStartEvent?: boolean;
  sendToolEndEvent?: boolean;

  // ── tool handling ──
  // NB: tool-type classification for the observability callback surface is set
  // via that handler's `toolTypeResolver`. The enforcing middleware tool hook
  // does not enrich tool input, so there is no tool-type map option here.
  skipToolTypes?: Iterable<string>;

  // ── HITL approval polling (interval defaults to the base config's 5 s) ──
  /** Milliseconds between approval polls; a positive finite number. */
  approvalPollIntervalMs?: number;
  /**
   * Client-side approval wait limit. `undefined` → wait until Core approves,
   * rejects or expires the approval (falling back to
   * `DEFAULT_APPROVAL_MAX_WAIT_MS` only when Core reports no expiry); a positive
   * finite number → give up after that long, fail closed with
   * `ApprovalTimeoutError` (the approval stays pending on the platform); `null`
   * → no client limit at all. Core's approval timeout has no upper bound, so
   * only a number here puts an absolute ceiling on the wait. Any other value
   * throws `OpenBoxConfigError` when the middleware is created. Aborting
   * `invoke()` also ends the wait (the call does not run).
   */
  approvalMaxWaitMs?: number | null;

  // ── instrumentation ──
  installInstrumentation?: boolean;
  instrumentationStrict?: boolean;
  databases?: readonly DatabaseDriverName[];

  // ── misc ──
  /**
   * Inject a pre-built runtime (owns its own client, identity, adapter, and
   * approval semantics). When set, it WINS: the identity/config options above
   * are ignored — no second client is built and no credentials are merged into
   * it — and `close()` closes this runtime (and therefore its client).
   */
  runtime?: OpenBoxRuntime;
  logger?: Logger;
  /** Injectable fetch for tests (e.g. a fixture-backed Core stub); defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
}

/** Options with all send flags + defaults applied (used inside the hooks). */
export interface ResolvedMiddlewareOptions {
  sessionId: string | null;
  agentName: string | null;
  taskQueue: string;
  sendChainStartEvent: boolean;
  sendChainEndEvent: boolean;
  sendLlmStartEvent: boolean;
  sendLlmEndEvent: boolean;
  sendToolStartEvent: boolean;
  sendToolEndEvent: boolean;
  skipToolTypes: Set<string>;
  logger: Logger | undefined;
}

/** Apply defaults to the event/behavior options (config-layer options handled separately). */
export function resolveMiddlewareOptions(
  options: OpenBoxLangChainMiddlewareOptions
): ResolvedMiddlewareOptions {
  return {
    sessionId: options.sessionId ?? null,
    agentName: options.agentName ?? null,
    taskQueue: options.taskQueue ?? "langchain",
    sendChainStartEvent: options.sendChainStartEvent ?? true,
    sendChainEndEvent: options.sendChainEndEvent ?? true,
    sendLlmStartEvent: options.sendLlmStartEvent ?? true,
    sendLlmEndEvent: options.sendLlmEndEvent ?? true,
    sendToolStartEvent: options.sendToolStartEvent ?? true,
    sendToolEndEvent: options.sendToolEndEvent ?? true,
    skipToolTypes: new Set(options.skipToolTypes ?? []),
    logger: options.logger
  };
}

/**
 * Reject an approval wait option that is not a positive finite number of
 * milliseconds (`approvalMaxWaitMs` may also be `null`). `NaN` (for example
 * `Number(process.env.UNSET)`) or `Infinity` would silently disable the hard
 * limit and the no-expiry fallback, and an interval of 0 would poll Core back
 * to back for the approval's whole lifetime.
 */
export function validateApprovalWaitOptions(options: OpenBoxLangChainMiddlewareOptions): void {
  const check = (name: string, value: unknown, allowNull: boolean): void => {
    if (value === undefined || (allowNull && value === null)) return;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return;
    throw new OpenBoxConfigError(
      `${name} must be a positive finite number of milliseconds${allowNull ? " or null" : ""}, ` +
        `got ${typeof value === "number" ? String(value) : typeof value}`
    );
  };
  check("approvalMaxWaitMs", options.approvalMaxWaitMs, true);
  check("approvalPollIntervalMs", options.approvalPollIntervalMs, false);
}
