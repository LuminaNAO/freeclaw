# Provider baseUrl/apiKey changes after a hot reload

## 2026-12-04 Stale endpoint and key after a config change

A gateway hot-reloaded a change to `models.providers.<id>.baseUrl` and `models.providers.<id>.apiKey`
("config hot reload applied (models.providers.<id>.baseUrl, models.providers.<id>.apiKey)"), but agent turns kept
sending the old key to the old endpoint until `<agentDir>/models.json` and `<agentDir>/auth-profiles.json` were edited
by hand. A one-shot CLI turn on the same host used the new values.

### Root cause (three layers, each enough to keep one stale value)

1. **Captured config.** Channel monitors take their config once at start and pass that object into every
   `runEmbeddedPiAgent` call. A `models.*` change only restarts the heartbeat, so the turn still received the
   pre-reload `models.providers`. `ensureOpenClawModelsJson` projects that object onto the new source snapshot with a
   merge patch, which re-applies the old baseUrl/apiKey, and `resolveModel` reads the old baseUrl straight from it.
   The CLI path loads config fresh, which is why it was fine.
2. **models.json merge.** In merge mode a non-empty `apiKey` already in `models.json` was preserved even when config
   set a different one (only SecretRef-managed providers were refreshed). An explicit `baseUrl` already won.
3. **Auth order.** `resolveApiKeyForProvider` tries auth profiles before `models.providers.<id>.apiKey`. A static
   `api_key` profile `<id>:default` (written by onboarding) therefore kept winning over the changed config key.

### Fix

- `withLiveModelProviders` (`src/agents/live-provider-config.ts`) overlays the active runtime snapshot's `models`
  section onto the caller's config at the start of `runEmbeddedPiAgent` and `compactEmbeddedPiSessionDirect`.
- `mergeWithExistingProviderSecrets`: an `apiKey` set in config (string or SecretRef) is never replaced by the old
  `models.json` value. SecretRef-managed keys still persist as markers only.
- `resolveAuthProfileOrder`: when config sets a literal (non-marker) `apiKey` for the provider and there is no explicit
  auth order, stored `api_key` profiles for that provider are skipped. OAuth/token profiles, `auth.order`, a preferred
  profile and a user-pinned session profile still win.
- Unchanged: a discovered/implicit provider with no `baseUrl`/`apiKey` in config keeps the stored values.

### Verify live

1. Provider `X` in `openclaw.json` with baseUrl A and apiKey K1; one agent turn on X succeeds.
2. Change to baseUrl B and apiKey K2 (`config.patch` or edit the file); wait for "config hot reload applied".
3. Send one message on a channel that was running before the change. The request goes to B with K2 (provider logs or
   an endpoint that records requests), and `<agentDir>/models.json` now holds baseUrl B for X. No restart, no hand
   edits. `auth-profiles.json` is left as is; its `X:default` api_key profile is just no longer used.

Test: `src/agents/pi-embedded-runner/run.provider-config-hot-reload.test.ts`.
