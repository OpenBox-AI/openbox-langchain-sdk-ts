# Release status

**Versioned 3.1.0.** This package and its example now require base SDK
`^2.2.0` (2.2.0 is the base release that contains OpenBox-AI/openbox-sdk-ts#9,
not yet published). Until it is published `npm ci` fails (no published version
satisfies `^2.2.0`), so CI fails; the lockfiles still record 2.1.0. Regenerate
both lockfiles with `npm install` once the base release is out. Publishing this adapter still
requires explicit approval.

## Pending: base SDK floor `^2.2.0`

The approval wait and the gates need the base SDK release after 2.1.0:

- `ApprovalPoller`'s `fallbackMaxWaitMs`: the 60 min limit applied only when
  Core reports no `approval_expiration_time`. 2.1.0 ignores the option, so such
  a wait would never end. The poller options are named explicitly in
  `runtime-builder.ts`, so an older base fails to compile instead of silently
  dropping the fallback.
- `evaluateLifecycle(event, { signal })`: a caller abort ends the approval wait.
- The client's refusal, outage-retry and error-level fail-open behaviour the
  middleware tests assert.

Against published 2.1.0 the source does not compile, and the tests above fail.

## Resolved: base SDK now a published npm semver

`@openbox-ai/openbox-sdk-ts@2.1.0` is published on npm with the
adapter-facing API this package targets (`./config`, `./runtime`,
`./adapters`, `./context`, `./instrumentation`, `./conformance`, `./client`).

- Root `package.json` depends on `"@openbox-ai/openbox-sdk-ts": "^2.1.0"`;
  `package-lock.json` resolves it from `registry.npmjs.org` (integrity-pinned
  tarball, no symlink).
- `examples/content-builder-agent` declares the same `^2.1.0` directly (its
  smoke script imports base SDK subpaths), plus the in-repo
  `file:../..` link to this adapter — expected for an in-repo example, not
  shipped in the tarball.
- No `file:` / `link:` / `../` references to the base SDK remain in any
  manifest or lockfile.

## Verified locally against published base 2.1.0

- Fresh `npm ci` installs in the root and example both resolve base 2.1.0 from
  the registry tarball, with no sibling-checkout symlink.
- Full gate green: `lint`, `typecheck`, `test` (140 tests across 20 files, with
  coverage), `build`, `import:check` (root stays import-light).
- Example typechecks and the offline smoke agent
  (`npm run smoke` in the example directory) completes end-to-end with zero
  network calls.
- Tarball (`npm pack --dry-run`) ships `dist/`, `README.md`, `LICENSE`, and
  `package.json` (87 files, ~59.6 kB packed).
- `X-OpenBox-SDK-Version` brands as `openbox-langchain-typescript-v<pkg>`
  (identity test).
- ESM-only, Node `>=24.10.0`, exports for `.` and `./middleware`.

## Version: 3.1.0

3.0.1 is already published on npm, so this release is 3.1.0. It is a minor
release, not a patch, because behaviour changes:

- an approval wait lasts until the approval's own expiry (60 min only when Core
  reports none), and aborting `invoke()` ends it;
- `approvalMaxWaitMs` and `approvalPollIntervalMs` are validated at
  construction: `0`, a negative number or `NaN` now throws `OpenBoxConfigError`
  where 3.0.1 accepted it;
- a Core refusal, a malformed 2xx and a credential failure block under every
  `onApiError` policy (from base SDK 2.2.0).

The package version and outbound SDK identity are both **3.1.0**. Publishing is
gated on explicit approval and on base SDK 2.2.0 being published first.

## Version: 3.0.1 (published)

`@openbox-ai/openbox-langchain-governance@3.0.0` is published on npm. This patch
raises the base SDK dependency to `^2.1.0` so installations include the fix
that keeps Node alive while waiting for approval. The package version and
outbound SDK identity are both **3.0.1**.

Publishing is gated on explicit approval; do not publish as part of
implementation.

## Breaking in 3.0.0: `validate` option removed

`createOpenBoxLangChainMiddleware` no longer accepts `validate`. It always checks
the API key (and, for v3, the workload identity) against Core before returning,
and config is always validated. Tests and offline runs use a fake Core that
answers `/auth/validate` (the base `FakeCore` does) or inject a `runtime` whose
client does. One consequence: the middleware cannot be created while Core is
unreachable, whatever `onApiError` says.

## Resolved: IAM v3 and approval-wait dependency floor (superseded by `^2.2.0`)

The `^2.1.0` dependency floor supplied the published IAM v3 APIs:
`OpenBoxClient.fromConfig`, `workloadPrivateKey`, `OpenBoxWorkloadAuthError`, and
the `AgentIdentityMethod` root type. Both lockfiles resolve base 2.1.0 from npm.
Base 2.1.0 also keeps the approval polling timer referenced so pending approvals
do not cause Node to exit with an unsettled top-level await.
The local checks above verify SDK compatibility and offline behavior; they do
not establish deployed Core/Keycloak integration status.
