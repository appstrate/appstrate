// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /api/runs/remote` — create a run that will be executed on the
 * caller's host (CLI, GitHub Action, self-hosted runner). Returns sink
 * credentials the caller plugs into `HttpSink` to post signed telemetry
 * events back.
 *
 * `PATCH /api/runs/:id/sink/extend` — extend `sink_expires_at` for a
 * long-running remote run.
 *
 * Both routes authenticate via JWT bearer (interactive CLI) or API key
 * with the `agents:run` scope (headless — GitHub Action, CI); an inline
 * `source` also takes `agents:write`. HMAC-signed
 * event ingestion lives in a separate router (`runs-events.ts`) because
 * its auth model is fundamentally different.
 *
 * Contract: this router plus `openapi/paths/runs.ts`; the sink-credential
 * shape is owned by `services/run-creation.ts`. There is no `docs/specs/`
 * directory in this repo.
 */

import { Hono } from "hono";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { prefixedId } from "@appstrate/db/ids";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { getEnv } from "@appstrate/env";
import { isBlankMessage, type RecordedMessage } from "@appstrate/core/agent-message";
import { FILE_URI_PREFIX, UPLOAD_URI_PREFIX } from "@appstrate/core/file-uri";
import { logger } from "../lib/logger.ts";
import { rateLimit } from "../middleware/rate-limit.ts";
import { idempotency } from "../middleware/idempotency.ts";
import {
  assertCanComposeInline,
  requireInlineComposeForInlineSource,
} from "../middleware/guards.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { requestPayerUserId } from "../services/model-providers/credential-chain.ts";
import { declaredSkillsFillContextWarnings } from "../services/skill-launch-warnings.ts";
import { requireRunnerProtocol } from "../lib/runner-protocol.ts";
import {
  invalidRequest,
  notFound,
  forbidden,
  ApiError,
  type ResolutionFieldError,
} from "../lib/errors.ts";
import { readJsonBody } from "@appstrate/core/request-body";
import { getActor } from "../lib/actor.ts";
import { runVisibilityFilter } from "../lib/run-visibility.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import { getPlatformRunLimits } from "../services/run-limits.ts";
import {
  assertLaunchDependenciesAccessible,
  assertDraftSelectorAllowed,
  assertDependencyDraftOverridesAllowed,
} from "../lib/package-access.ts";
import { runInlinePreflight } from "../services/inline-run-preflight.ts";
import type { IntegrationManifestCache } from "../services/integration-service.ts";
import { paramOf } from "../services/request-files.ts";
import {
  collectFileRefs,
  resolveParameters,
  type RequestedAgent,
} from "../services/request-resolution.ts";
import { messageRefusal } from "../services/message-refusal.ts";
import {
  assertConnectionOverridesAllowed,
  connectionOverridesSchema,
  dependencyOverridesSchema,
  runInputSchema,
  runMessageSchema,
} from "../lib/launch-schemas.ts";
import {
  insertShadowPackage,
  deleteOrphanShadowPackage,
} from "../services/inline-shadow-package.ts";
import { createRun } from "../services/run-creation.ts";
import { resolveRunnerContext } from "../lib/runner-context.ts";
import { resolveRegistryAgent } from "../services/registry-run-resolver.ts";
import { getPackageSettingsInForce } from "../services/package-settings.ts";
import { resolveRunPreflight } from "../services/run-pipeline.ts";
import { launchSpacesLookup } from "../lib/launch-spaces.ts";
import {
  declaresLocalIntegration,
  toLaunchOverrides,
  type LaunchOverrides,
} from "../services/integration-connection-resolver.ts";
import { versionRefOf } from "../services/agent-version-resolver.ts";
import { assertSpaceInScope } from "../services/space-lookup.ts";
import { asJSONSchemaObject, type JSONSchemaObject } from "@appstrate/core/form";
import type { LoadedPackage } from "../types/index.ts";
import type { AppEnv } from "../types/index.ts";
import { assertNoRemoteAssistant } from "../services/assistant/launch.ts";
import { loopRunId } from "../services/request-run-launch.ts";

/** Under `SANDBOX_EGRESS=closed`, a sandbox integration run on the caller's machine is refused. */
async function assertSandboxEgressEnforceable(
  agentManifest: Record<string, unknown>,
  manifestCache: IntegrationManifestCache,
): Promise<void> {
  if (getEnv().SANDBOX_EGRESS !== "closed") return;
  if (!(await declaresLocalIntegration(agentManifest, manifestCache))) return;
  throw new ApiError({
    status: 409,
    code: "sandbox_egress_unenforceable",
    title: "Conflict",
    detail:
      "This agent declares an integration that runs in a sandbox, and this instance closes the " +
      "sandbox's network (SANDBOX_EGRESS=closed). A remote run executes on the caller's machine, " +
      "whose network the platform cannot restrict: run the agent on the platform instead.",
  });
}

// ---------------------------------------------------------------------------
// Body schema
// ---------------------------------------------------------------------------

/**
 * Maximum size of the `contextSnapshot` payload, in serialised bytes.
 * The server stores it verbatim — capping prevents a misbehaving or
 * malicious runner from injecting arbitrary blobs.
 */
const CONTEXT_SNAPSHOT_MAX_BYTES = 16 * 1024;

/** Why the platform's files never reach a remote run. */
const NOT_PROVISIONED =
  "the run executes on the caller's host, whose workspace the platform does not provision";

export const CreateRemoteRunBodySchema = z
  .object({
    // Two source shapes:
    //   - `inline`   — ad-hoc manifest + prompt shipped in the request
    //                  body. Used by GitHub Action and any runner that
    //                  builds the agent dynamically. Always lands on a
    //                  shadow ephemeral package ("Inline" badge in UI).
    //   - `registry` — the runner declares which package it's running
    //                  by id; the server reads the manifest from its own
    //                  catalog. Deterministic attribution, no fingerprint
    //                  reconciliation, no spoof surface.
    //
    // Neither shape accepts `modelId`. A remote run resolves no
    // platform model at creation — the runner executes on its own host with
    // its own model + credentials, so `runs.model_label` / `runs.model_source`
    // stay NULL and inference routed through `/api/llm-proxy` is resolved from
    // each call's own body. Both variants are `.strict()` (like the envelope),
    // so a client that sends it gets an explicit 400, never a silent drop.
    source: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("inline"),
          manifest: z.record(z.string(), z.unknown()).overwrite(toPgSafe),
          prompt: z.string().overwrite(toPgSafe).min(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal("registry"),
          packageId: z.string().min(1),
          // `stage` discriminates draft vs published — kept distinct from
          // the parent `source` discriminator (which selects inline vs
          // registry) to avoid the `source.source` collision.
          stage: z.enum(["draft", "published"]).default("published"),
          spec: z.string().optional(),
          /**
           * SRI digest the runner received with the bundle download
           * (`X-Bundle-Integrity`). Optional: when present, the server
           * logs a warning if the version it just resolved produces a
           * different artifact (drift between bundle download and run
           * creation). The bundle is already on the runner's host, so
           * we don't reject — refusing the run wastes the runner's work
           * for no security gain (no untrusted bytes are loaded server-side).
           */
          integrity: z.string().optional(),
        })
        .strict(),
    ]),
    spaceId: z.string().min(1),
    message: runMessageSchema
      .extend({
        files: z
          .never(`A remote run takes a \`text\` alone, without files: ${NOT_PROVISIONED}.`)
          .optional(),
      })
      .optional(),
    input: runInputSchema.optional().default({}),
    // Per-run dependency version overrides — run-level, applies to
    // both source shapes. `"draft"` opts a declared skill/integration into its
    // working copy; any other value replaces the manifest pin. The KEY gate and
    // pin resolution happen in `freezeRunSpawnDependencies`.
    dependency_overrides: dependencyOverridesSchema.optional(),
    // Run-level, both source shapes. The KEY gate needs the effective manifest:
    // each branch asks it below.
    connection_overrides: connectionOverridesSchema.optional(),
    contextSnapshot: z
      .record(z.string(), z.unknown())
      .overwrite(toPgSafe)
      .optional()
      .refine(
        (snap) => !snap || JSON.stringify(snap).length <= CONTEXT_SNAPSHOT_MAX_BYTES,
        `contextSnapshot exceeds ${CONTEXT_SNAPSHOT_MAX_BYTES} bytes`,
      ),
    // Closed like the root: this body already carries `contextSnapshot` in
    // camelCase by carve-out, so `sink: { ttlSeconds }` is the confusion the
    // shape invites. Open, that typo is stripped while `body.sink` stays
    // truthy, the run silently takes REMOTE_RUN_SINK_DEFAULT_TTL_SECONDS (2h)
    // and a long run's events are refused in flight — while the SAME field
    // misspelt on `PATCH /api/runs/{id}/sink/extend` is a 400.
    sink: z
      .strictObject({
        ttl_seconds: z.number().int().positive().max(86400).optional(),
      })
      .optional(),
  })
  .strict();

export const ExtendSinkBodySchema = z
  .object({
    ttl_seconds: z.number().int().positive().max(86400),
  })
  .strict();

/**
 * Reject platform-stored file inputs on remote runs. `upload://` and
 * `appfile://` file-field values reference bytes the platform holds; a remote
 * run executes on the caller's host, whose workspace the platform never
 * provisions — those bytes can never be delivered there, so the remote agent
 * would silently find no file. Fail loud and early instead. `data:` URIs are
 * self-contained (the runner materializes them itself) and pass through.
 * `collectFileRefs` additionally rejects any file-field value that is none of
 * the three URI forms, which is the desired strictness here.
 */
function assertNoPlatformFileRefs(
  inputSchema: JSONSchemaObject,
  input: Record<string, unknown>,
): void {
  for (const ref of collectFileRefs(inputSchema, input)) {
    if (ref.kind === "upload" || ref.kind === "file") {
      // The ref's `kind` is a DISCRIMINANT, not a URI scheme: the `file` kind is
      // carried by `appfile://`, never `file://` — which names the caller's
      // local filesystem and is precisely the scheme this project refused. Map
      // kind → scheme off the shared constants so the wire-visible message can
      // never advertise a scheme the platform does not accept.
      const scheme = ref.kind === "upload" ? UPLOAD_URI_PREFIX : FILE_URI_PREFIX;
      const param = paramOf(ref.origin);
      throw invalidRequest(
        `Field '${param}' references a platform-stored file (${scheme}) which is ` +
          `not supported on remote runs — ${NOT_PROVISIONED}. Inline the content as a ` +
          "'data:<mime>;name=<file>;base64,<payload>' URI instead.",
        param,
      );
    }
  }
}

/** The message its run records, judged as on every door that launches one. */
function judgedMessage(
  requested: RequestedAgent,
  { message, input }: Pick<z.infer<typeof CreateRemoteRunBodySchema>, "message" | "input">,
): RecordedMessage | null {
  const refusal = messageRefusal(requested, {
    message,
    input,
    newRequest: true,
    continuesRun: false,
    sendsFiles: false,
  });
  if (refusal) throw refusal;
  return message?.text && !isBlankMessage(message) ? { text: message.text, files: [] } : null;
}

export function createRunsRemoteRouter() {
  const router = new Hono<AppEnv>();

  // The mounted guard is `agents:run`; an inline source also needs `agents:write`. The body
  // names the source, so the in-front middleware gives a caller who cannot compose the inline
  // refusal, and the handler re-asserts it on the parsed shape.
  router.post(
    "/runs/remote",
    rateLimit(getPlatformRunLimits().per_org_global_rate_per_min),
    requireInlineComposeForInlineSource(),
    requirePermission("agents", "run"),
    // Before `idempotency()`, so a cached 201 is never replayed to a runner
    // the platform would refuse, and before anything the handler writes.
    requireRunnerProtocol,
    idempotency(),
    async (c) => {
      const body = await readJsonBody(c, CreateRemoteRunBodySchema);

      const orgId = c.get("orgId");
      const actor = getActor(c);
      // The caller binds the run to one of their spaces. The body value
      // is authoritative for this write surface, but it MUST be proven to
      // belong to the caller's org BEFORE any credential-bearing resolution
      // runs against it — otherwise a principal in org A could name an
      // space owned by org B and receive org B's decrypted connection
      // credentials. Assert org membership up front (404 on mismatch); every
      // downstream resolver keys on this spaceId.
      const spaceId = body.spaceId;
      // The caller's authenticated space context (`c.get("spaceId")`,
      // resolved by `requireSpaceContext` from a credential pin — API key, OIDC
      // bearer, any module auth strategy — or the X-Space-Id header) is
      // the space-scope boundary for this write. The org-scope assertion below
      // only proves space∈org, so without this check a credential pinned to space
      // A could name a sibling space B in the body and escape its space scope (the
      // path-param `pinnedSpaceScopeGuard` doesn't cover the body). Enforced for
      // EVERY auth method — gating on `authMethod === "api_key"` would leave
      // the same escape open to any module strategy that pins a space
      // (e.g. oauth2-end-user bearers).
      const pinnedSpaceId = c.get("spaceId");
      if (pinnedSpaceId && spaceId !== pinnedSpaceId) {
        throw forbidden("Caller's space scope does not include this space");
      }
      await assertSpaceInScope({ orgId, spaceId });

      const src = body.source;

      let agentForRun: LoadedPackage;
      let overrideVersionLabel: string | undefined;
      let message: RecordedMessage | null;
      let effectiveInput: Record<string, unknown> | null;
      // Attribution path counter — emitted once per request so we can
      // track the inline-vs-registry split over time.
      let attributionPath: "registry" | "inline_shadow";
      let warnings: ResolutionFieldError[];
      // The models a runner told of none starts on: the settings in force, else the default.
      let inheritedModelIds: readonly string[] = [];
      // Both preflights seed the versions used for this launch.
      let manifestCache: IntegrationManifestCache;
      let launchOverrides: LaunchOverrides | null;
      // Normalize an empty map to null (mirrors the platform run route): a
      // non-null map on the row means the run carried explicit overrides.
      const dependencyOverrides =
        body.dependency_overrides && Object.keys(body.dependency_overrides).length > 0
          ? body.dependency_overrides
          : null;
      // A dependency opted into its working copy needs the SAME authority here
      // as on the platform run route: the host the run executes on changes
      // nothing about who owns the unpublished bytes. Asked once per branch
      // rather than once above them, because the gate now judges the keys
      // against the EFFECTIVE manifest and the two branches get that manifest
      // from different places — the catalog here, the request body there. Both
      // placements stay ahead of every write this handler makes (the inline
      // branch's shadow package row is inserted after its own).
      if (src.kind === "registry") {
        await assertNoRemoteAssistant(src.packageId, actor);
        // Server-resolved attribution. The runner names the package; we
        // load manifest+prompt from our own catalog. No fingerprint
        // reconciliation, no shadow row, no "Inline" badge.
        //
        // FIRST, and before the draft-authority gate below: this is where the
        // execution question is asked, and its `not_placed` answer is the same
        // 404 a nonexistent id gets. The platform run route gets that ordering
        // from its middleware (`requireAgent()` loads the agent before the
        // handler runs at all); here the handler owns it, and asking authority
        // first would answer `403 draft_not_writable` for a package the caller
        // is not entitled to know exists.
        const resolved = await resolveRegistryAgent({
          orgId,
          spaceId,
          packageId: src.packageId,
          stage: src.stage,
          spec: src.spec,
          ...(src.integrity ? { integrityHint: src.integrity } : {}),
        });
        // `stage: "draft"` is `?version=draft` spelled for this surface, so it
        // answers to the one predicate that says who owns a working copy —
        // otherwise the 403 the platform run route returns is a formality any
        // caller holding `agents:run` steps around by posting here instead.
        await assertDraftSelectorAllowed(c, src.packageId, src.stage);
        agentForRun = resolved.agent;
        overrideVersionLabel = resolved.versionLabel;
        attributionPath = "registry";
        assertConnectionOverridesAllowed(
          agentForRun.manifest as unknown as Record<string, unknown>,
          body.connection_overrides,
        );
        launchOverrides = toLaunchOverrides(body.connection_overrides, "run_override");
        await assertDependencyDraftOverridesAllowed(
          c,
          dependencyOverrides,
          agentForRun.manifest as unknown as Record<string, unknown>,
        );

        // A cataloged agent has settings in force here, so the run's input
        // resolves through the same four layers as a platform run: author
        // defaults < editor defaults < caller input, with locked fields
        // refused (400 `locked_input_field`). There is no schedule layer here.
        const settings = await getPackageSettingsInForce({ orgId, spaceId }, agentForRun.id);
        inheritedModelIds = settings.modelIds;
        message = judgedMessage({ agent: agentForRun, settings }, body);
        // The manifest is server-authored (came from our own catalog), so
        // structural validation is unnecessary — only the AJV schema check.
        const parameters = resolveParameters({
          inputSchema: agentForRun.manifest.input?.schema,
          settings,
          overlay: {
            origin: "input",
            values:
              body.input && typeof body.input === "object" && !Array.isArray(body.input)
                ? (body.input as Record<string, unknown>)
                : undefined,
          },
          continuesRun: false,
        });
        if (parameters.errors) {
          const first = parameters.errors[0]!;
          throw new ApiError({
            status: 400,
            code: "invalid_input",
            title: "Invalid Input",
            detail: first.field ? `${first.field}: ${first.message}` : first.message,
          });
        }
        effectiveInput = parameters.input;

        manifestCache = new Map();
        warnings = await resolveRunPreflight({
          manifestCache,
          dependencyOverrides,
          agent: agentForRun,
          versionRef: versionRefOf(overrideVersionLabel),
          orgId,
          spaceId,
          actor,
          launchOverrides,
          launchSpaces: launchSpacesLookup(c, ["agents:run"], {
            version: src.stage,
            dependencyOverrides,
          }),
          // The run executes on the caller's machine, with its own tools.
          remoteRunner: true,
          noServeWithoutConnection: true,
        });
        await assertSandboxEgressEnforceable(
          agentForRun.manifest as unknown as Record<string, unknown>,
          manifestCache,
        );
      } else {
        // Composing: `agents:write` on top of the route's `agents:run` —
        // mirror of `canComposeInline` (@appstrate/core/permissions).
        await assertCanComposeInline(c);
        // Nothing holds a run executing elsewhere to its launcher's tools.
        if (loopRunId(c) !== undefined) {
          throw forbidden(
            "A run or a conversation launches its inline runs on the platform: launch this one with `runInline`.",
          );
        }
        // Inline path — the runner ships a manifest+prompt blob. Validate
        // structurally, then create a shadow LoadedPackage. All inline
        // runs land on a shadow ephemeral package ("Inline" badge in UI);
        // callers who want deterministic attribution use kind=registry.
        // The posted manifest IS the effective one on this branch — it is the
        // definition the run executes — so the keys are judged against it
        // before the preflight resolves a single pin.
        await assertDependencyDraftOverridesAllowed(c, dependencyOverrides, src.manifest);

        const preflight = await runInlinePreflight({
          authorizeDependencies: (manifest) => assertLaunchDependenciesAccessible(c, manifest),
          launchSpaces: launchSpacesLookup(c, ["agents:write", "agents:run"], {
            dependencyOverrides,
          }),
          orgId,
          spaceId,
          actor,
          // Same overrides `createRun` freezes with below, so the preflight
          // memo holds the versions the run will spawn.
          dependencyOverrides,
          noServeWithoutConnection: true,
          // The run executes on the caller's machine, with its own tools.
          remoteRunner: true,
          body: {
            manifest: src.manifest,
            prompt: src.prompt,
            input: body.input,
            connection_overrides: body.connection_overrides,
          },
        });

        message = judgedMessage({ agent: preflight.agent }, body);
        await assertSandboxEgressEnforceable(
          preflight.agent.manifest as unknown as Record<string, unknown>,
          preflight.manifestCache,
        );
        agentForRun = preflight.agent;
        await insertShadowPackage({
          orgId,
          createdBy: actor.type === "user" ? actor.id : null,
          agent: agentForRun,
        });
        attributionPath = "inline_shadow";

        effectiveInput = preflight.effectiveInput;
        warnings = preflight.warnings;
        launchOverrides = preflight.launchOverrides;
        // Already seeded with the PINNED integration manifests — `createRun`
        // reuses it instead of resolving every pin a second time.
        manifestCache = preflight.manifestCache;
      }

      // Reject platform-stored file inputs (upload:// / appfile://) that can
      // never reach a remote host's workspace. Applies to both source shapes:
      // `agentForRun.manifest` is the resolved manifest in either branch.
      const fileInputSchema = agentForRun.manifest.input?.schema;
      const runId = prefixedId("run");
      let result: Awaited<ReturnType<typeof createRun>>;
      try {
        if (fileInputSchema) {
          assertNoPlatformFileRefs(asJSONSchemaObject(fileInputSchema), effectiveInput ?? {});
        }

        const runner = await resolveRunnerContext(c);
        result = await createRun({
          runId,
          orgId,
          spaceId,
          actor,
          agent: agentForRun,
          ...(overrideVersionLabel ? { overrideVersionLabel } : {}),
          message,
          input: effectiveInput,
          dependencyOverrides,
          launchOverrides,
          apiKeyId: c.get("apiKeyId") ?? undefined,
          sink: body.sink ? { ttlSeconds: body.sink.ttl_seconds } : undefined,
          contextSnapshot: body.contextSnapshot,
          runnerName: runner.name,
          runnerKind: runner.kind,
          manifestCache,
        });
      } catch (err) {
        // A refused inline run leaves no run row, so its shadow package is purged.
        if (attributionPath === "inline_shadow") await deleteOrphanShadowPackage(agentForRun.id);
        throw err;
      }

      logger.info("runs.remote.attribution", {
        runId: result.runId,
        orgId,
        spaceId,
        path: attributionPath,
        packageId: agentForRun.id,
        versionLabel: overrideVersionLabel ?? null,
      });

      await recordAuditFromContext(c, {
        action: "run.triggered",
        resourceType: "run",
        resourceId: result.runId,
        after: {
          packageId: agentForRun.id,
          versionLabel: overrideVersionLabel ?? null,
          origin: "remote",
          attributionPath,
        },
      });

      const skillWarnings = await declaredSkillsFillContextWarnings({
        agentManifest: agentForRun.manifest as unknown as Record<string, unknown>,
        orgId,
        dependencyOverrides,
        packageId: agentForRun.id,
        modelIds: inheritedModelIds,
        payerUserId: requestPayerUserId(c),
      });

      // Operation envelope (one-time sink credentials are not part of the
      // run resource). The run id field is `id`.
      c.status(201);
      return c.json({
        id: result.runId,
        ...result.sinkCredentials,
        warnings: [...warnings, ...skillWarnings],
      });
    },
  );

  // PATCH /api/runs/:id/sink/extend — push out sink_expires_at for a
  // long-running remote run. Same auth as creation: agents:run. Runs are
  // space-scoped but this route resolves the run by id (not space path), so
  // tenancy AND run visibility are both predicates on the UPDATE below.
  router.patch(
    "/runs/:id/sink/extend",
    rateLimit(30),
    requirePermission("agents", "run"),
    async (c) => {
      const runId = c.req.param("id");
      if (!runId) throw invalidRequest("id path parameter is required", "id");

      const body = await readJsonBody(c, ExtendSinkBodySchema);

      const env = getEnv();
      const ttl = Math.min(body.ttl_seconds, env.REMOTE_RUN_SINK_MAX_TTL_SECONDS);
      const newExpiresAt = new Date(Date.now() + ttl * 1000);

      // Update only open sinks (not closed, not already expired) inside the
      // caller's org AND space, and only among the runs the caller may READ.
      // Tenancy is not visibility: `agents:run` gates the action, the
      // `runVisibilityFilter` predicate gates WHICH rows, exactly as
      // `runs:cancel` + `assertRunVisible` do on POST /runs/:id/cancel. Without
      // it a member who cannot even see a colleague's run could push out its
      // sink expiry and bump `last_heartbeat_at`, defeating the stall watchdog,
      // and read the 200-vs-404 as a liveness oracle over the whole space.
      // A row outside any of these → 404, so nothing leaks about its existence.
      const orgId = c.get("orgId");
      // Bumping `last_heartbeat_at` alongside `sink_expires_at` turns
      // /sink/extend into the canonical keep-alive: runners that are
      // alive but idle (waiting on a long LLM call, sleeping between
      // polls) prove liveness here without needing to fabricate a
      // low-signal event. The watchdog reads `last_heartbeat_at`
      // exclusively, so extend must touch it.
      const updated = await db
        .update(runs)
        .set({ sinkExpiresAt: newExpiresAt, lastHeartbeatAt: new Date() })
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.orgId, orgId),
            eq(runs.spaceId, c.get("spaceId")),
            runVisibilityFilter(c),
            sql`sink_closed_at IS NULL`,
            sql`sink_expires_at >= now()`,
          ),
        )
        .returning({ id: runs.id });

      if (updated.length === 0) {
        throw notFound(`run ${runId} not found, or its sink is closed or expired`);
      }

      // Operation result, not a resource: `sink_expires_at` is internal
      // server state deliberately NOT projected on the Run DTO (see
      // runRowToWireDto), so a full Run fetch here would not even carry the
      // value the caller asked to extend. No first-party client reads this
      // body today (the CLI/runtime keep-alive is POST /events/heartbeat);
      // the field naming is aligned with the resource convention (`id`,
      // no `runId` alias) for third-party runners.
      return c.json({ id: runId, expiresAt: newExpiresAt.toISOString() });
    },
  );

  return router;
}
