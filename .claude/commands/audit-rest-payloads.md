---
description: Exhaustive REST payload audit — dispatches an agent that authors and runs an Opus multi-agent workflow to find every mutating endpoint that doesn't return its full resource, plus every legacy field or compat envelope still beside one
---

# /audit-rest-payloads — REST mutation-response audit

100%-coverage audit of the API's mutating endpoints against one target: **every mutation returns the full resource payload, with zero legacy/backward-compat cruft.** The audit is read-only: it reports the gap, and the user decides what gets fixed. It delegates to a single orchestrator agent whose job is to author and run an **Opus multi-agent `Workflow`** that parses the entire codebase exhaustively — no router, module, or path skipped — then synthesizes a tracked report.

## When to use

- After a convention sweep (e.g. #646) to confirm nothing was missed and to find the next batch
- Before a release, to prove the mutation surface is uniform
- Whenever a new router/module is added and you want to check it conforms
- Periodic health-check on REST consistency

## The convention (authoritative — the target shape)

> The code carries one form only (`docs/NO_TRANSITIONAL_CODE.md`): no alias beside the canonical field, no `deprecated: true` bridge, no compat envelope. Production has live consumers, so removing or renaming a field that ships is a **breaking change**: allowed, but deliberate and announced (see "Removing a field" below).

The target shape:

1. **Create (`POST`)** → `201` + the created resource, serialized by the **same serializer as its `GET` detail** (`$ref` the resource component schema directly — NOT `allOf: [Resource, {…}]`).
2. **Update (`PUT`/`PATCH`)** → `200` + the updated resource, same serializer as `GET` detail.
3. **Delete (`DELETE`)** → `204` empty.
4. **No legacy aliases, no compat envelopes.** On an existing endpoint, each item below is a defect to report:
   - duplicated id aliases next to the canonical `id` (`runId`, `packageId`, `modelId`, …)
   - `{ success: true }` / `{ ok: true }` booleans
   - operation-status scraps stapled onto a resource (`active`, `activated_at`, `lock_version`, `message`, `warnings`, `restored_version`, `deleted`, `updated`, …) **unless** they carry information that is genuinely NOT part of the resource AND a consumer needs it — in which case they belong in a documented, named envelope, not sprinkled at the top level. Default verdict: **remove**.
   - any `allOf: [ { $ref: Resource }, { …compat } ]` response schema — the target is the bare `$ref`.
5. **Legitimate action endpoints** keep their operation-result shape and are NOT targets (flag them so they're not false-positives):
   - one-time secret reveal (`POST /api-keys` raw key, webhook `rotate`)
   - flow initiation (`connect/oauth2` → `auth_url`/`state`)
   - presign envelope (`POST /uploads`)
   - multi-entity operation report (`packages/import*` → per-item results)
   - synthetic test (`webhooks/:id/test`, `*/test` connection checks, `runs/inline/validate` dry-run)
   - the OpenAI-compatible `POST /api/responses` surface (answers a Response object, not a platform resource)
   - transport passthroughs (`credential-proxy`/`llm-proxy`/`mcp` JSON-RPC, run-event HMAC ingestion ACKs) and browser auth flows (OIDC login/register/consent/activate, invite accept)
   - **bulk mutations** (`DELETE /runs`, `DELETE …/persistence`, `PUT /notifications/read-all`) — a mass delete/update is an action over a set, not a single resource. These keep a **documented operation result** (`{ deleted_count }` / `{ updated_count }`), NOT a 204 and NOT a resource. (Decision: 2026-06.)
     These return an operation result, not a single resource — that's correct.

## Removing a field

One PR, one form before it and one form after it:

1. Return the canonical shape and delete the other field in the same change, handler and OpenAPI together.
2. Migrate every in-repo consumer in that PR (`apps/web`, `apps/cli`, e2e, tests, docs, system packages).
3. `bun run detect:breaking` goes red. Acknowledge the break in the same PR: regenerate the baseline (`bun run openapi:baseline`) and declare it in `CHANGELOG.md`, naming the replacement.
4. Name in the PR body the consumers the repository cannot see (webhook receivers, API-key integrations): they learn of the break from the release notes.

`Appstrate-Version` gates nothing today (`apps/api/src/lib/api-versions.ts`): it does not keep an old shape alive.

## Behavior

When invoked, the executing assistant **drives the orchestration from the main thread** — sub-agents cannot call `Workflow` or `Agent` (those primitives exist only on the main thread), so do NOT delegate the orchestration to a single agent. The main thread either calls `Workflow` directly, or (if `Workflow` is unavailable) dispatches the Phase-1/Phase-2 agents itself in parallel via the `Agent` tool — exactly the pattern `/audit-casing` uses.

1. Records starting state: `git status` + `git log --oneline -5`. Note HEAD SHA. **Read the real HEAD — don't trust a cited SHA.**
2. Confirms the Workflow opt-in is satisfied — invoking this command IS the opt-in (these instructions tell you to call `Workflow`).
3. **List the route surface first** (don't hardcode): `ls apps/api/src/routes/*.ts`, then `find apps/api/src/modules packages/module-*/src -name 'routes.ts' -o -name 'router*.ts' -o -path '*/routes/*.ts'` (module routers are not all named `routes.ts`, and some modules live under `packages/`). Then orchestrate the audit, owning the fan-out yourself:
   - **Preferred — `Workflow`**: author an Opus workflow (`model: 'opus'` on every agent) with the Phase 1/2/3 design below and run it.
   - **Fallback — parallel `Agent` dispatch** (when `Workflow` isn't in the toolset): split the route files across ~6 Opus agents, dispatched in ONE message, each returning structured rows; then you (main thread) synthesize Phase 3 and the completeness cross-check yourself.
4. Relays the consolidated report to the user and asks whether to dispatch fix agents (one PR per family).

## Audit design — Phase 1/2/3 (drive from the main thread)

Use `model: 'opus'` on every audit agent. Handler reality (the actual `c.json(...)`, following one level into the service if delegated) wins over OpenAPI claims.

- **Phase 1 — Discover (fan-out, one agent per router/module slice).** Split all route files listed in step 3 across N agents (≈4–6 files each). Each agent returns, for EVERY `POST`/`PUT`/`PATCH`/`DELETE`/`router.all` route in its files, a structured row: `{ file, verb, path, handlerReturn (verbatim-ish c.json shape, following one level into the service if delegated), openapiResponseSchema (from apps/api/src/openapi/paths/*), getDetailSerializerExists (name or null), hasLegacyCompat (which fields), category }`. Force structured output with a JSON schema so rows merge cleanly.
- **Phase 2 — Classify + adversarially verify.** For each row, an Opus agent confirms the classification by reading the actual handler + OpenAPI + the GET-detail serializer: `conformant` / `stub` (id/bool only) / `partial` / `has-compat-shim` (returns resource BUT with legacy aliases/allOf to strip) / `legit-action`. Catch Phase-1 mislabels (OpenAPI claims a resource while the handler returns a stub, or vice-versa). Output per endpoint: `{ ...row, finalCategory, fieldsToRemove[], serializerToReuse, fixEffort: trivial|moderate|tricky, notes }`.
- **Phase 3 — Synthesize (main thread or a final agent).** Dedup, group by family (models, agents, packages, runs, orgs, integrations, webhooks, oidc, …), produce the report below. Run a completeness critic: cross-check the discovered route count against a fresh `grep -rEc "\.(post|put|patch|delete|all)\(" apps/api/src/routes apps/api/src/modules packages/module-*/src` and reconcile the surplus (service-file `Map.delete`/array ops, `router.use`/`router.all`); list any route file no Phase-1 agent covered. Note that looped package-CRUD factories expand ×4 package types at runtime — count logical defects AND runtime instances.

Coverage guarantees:

- Every route file listed in step 3 is assigned to exactly one Phase-1 agent (log the assignment; assert none dropped).
- Handler reality wins over OpenAPI claims.
- Distinguish the legitimate action exceptions (one-time secret, OAuth/flow init, presign envelope, multi-entity import report, synthetic test, transport passthroughs, browser auth flows) from real defects.
- Report every compat field (`runId`, `success`, `lock_version`, `active`, `packageId`, version aliases, …) with its known consumers.

Return this report (and nothing extraneous):

> ```
> # REST Payload Audit — HEAD <sha>
>
> ## Coverage
> - Route files scanned: N / N (list any uncovered)
> - Mutating endpoints found: M  (grep cross-check: M' — reconcile if ≠)
>
> ## Defects by family
> | endpoint | verb | current shape | defect | fix | serializer | effort |
> |---|---|---|---|---|---|---|
> … (one row per non-conformant endpoint)
>
> ## Legitimate action exceptions (not faults)
> - … (the ~5 + any others, with why)
>
> ## Compat fields to remove
> - … (field-level: where each legacy alias / allOf lives, + known consumers)
>
> ## Summary
> - Conformant: X | Stub: Y | Partial: Z | Compat-shim: W | Legit-action: A
> - Total cleanup endpoints: Y+Z+W
> - Suggested fix batching: one PR per family, smallest blast radius first
> ```

## After the audit completes

1. Relay the consolidated report.
2. If defects exist, propose the fix plan: **one PR per family**, each following "Removing a field" above. A PR that only completes a stub or partial response is additive and keeps `detect:breaking` green; one that removes a field is breaking and says so.
3. Each fix agent: branch from `origin/main`, worktree, `bun run check`, tests updated to assert the new shape, PR `Refs` a tracking issue, worktree cleaned up.
4. Ask the user before dispatching fix agents — don't auto-fix.

## Notes for the executing assistant

- **The main thread owns the orchestration.** `Workflow` and `Agent` exist only on the main thread — a spawned sub-agent cannot fan out further. Do NOT delegate the whole audit to one agent expecting it to run a Workflow; it will fail and fall back to a slow inline scan. Call `Workflow` yourself, or dispatch the Phase-1/2 Opus agents yourself in parallel.
- Opus on every audit agent — the classification is judgment-heavy (handler-vs-spec reconciliation, action-vs-defect calls).
- Read-only audit. No file is modified during the audit phase.
- **Production is live.** An audit finding is a plan input: the user approves each breaking change before it is made.
