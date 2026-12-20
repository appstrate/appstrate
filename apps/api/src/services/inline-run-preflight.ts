// SPDX-License-Identifier: Apache-2.0

/**
 * Shared preflight for inline-run endpoints.
 *
 * Runs every validation that has no durable side effect:
 *   1. Manifest shape (AFPS + inline caps)
 *   1b. Integration tool/scope selections against each integration's PINNED catalog
 *   1c. `connection_overrides` keys against the integrations the manifest declares
 *   2. input against the manifest's own AJV schema
 *   3. Agent readiness (prompt, skills, tools, integrations — a `[]` override on a `required`
 *      integration nothing imposes a set on is judged here, as `required_integration_unbound`)
 *
 * Two modes:
 *   - "fail-fast" (default) — throws on the first failing stage. Used by
 *     POST /api/runs/inline; running the pipeline with partial validation
 *     would be pointless, so early exit saves work.
 *   - "accumulate" — runs every stage that is independent of the previous
 *     one's output, collects ValidationFieldError entries from all of them,
 *     and throws a single `validation_failed` with every problem surfaced.
 *     Used by POST /api/runs/inline/validate, whose entire purpose is to let
 *     developers iterate on a manifest in one round-trip.
 *
 * Infrastructure errors (DB, Redis, Docker) always bubble up as-is — they
 * are never converted into ValidationFieldError entries. Only `ApiError`
 * instances raised by validation helpers are folded into the accumulator.
 *
 * Throws `ApiError` on any failure (same shape the routes already emit).
 */
import type { Actor } from "../lib/actor.ts";
import type { ConnectOfferPolicy } from "../lib/connect-offer-policy.ts";
import type { LaunchSpacesLookup } from "../lib/launch-spaces.ts";
import type { AgentManifest } from "../types/index.ts";
import {
  ApiError,
  internalError,
  validationFailed,
  type ResolutionFieldError,
  type ValidationFieldError,
} from "../lib/errors.ts";
import { parsePathMessage } from "../lib/field-errors.ts";
import { asJSONSchemaObject } from "@appstrate/core/form";
import { logger } from "../lib/logger.ts";
import { validateInput } from "./schema.ts";
import { resolveEffectiveInput } from "./input-resolution.ts";
import { validateInlineManifest } from "./inline-manifest-validation.ts";
import { validateAgentIntegrationSelections } from "./integration-scope-validation.ts";
import {
  resolveRunIntegrationVersions,
  type IntegrationManifestCache,
} from "./integration-service.ts";
import { buildShadowLoadedPackage, generateShadowPackageId } from "./inline-run.ts";
import { getInlineRunLimits } from "./run-limits.ts";
import { validateAgentReadiness, collectAgentReadiness } from "./agent-readiness.ts";
import { skillScriptWarnings } from "./skill-scripts-warning.ts";
import { VERSION_SELECTOR_DRAFT } from "./agent-version-resolver.ts";
import type { InlineRunBody } from "@appstrate/core/platform-types";
import { toLaunchOverrides, type LaunchOverrides } from "./integration-connection-resolver.ts";
import { connectionOverrideRefusals } from "../lib/launch-schemas.ts";

export interface InlineRunPreflightResult {
  manifest: AgentManifest;
  prompt: string;
  effectiveInput: Record<string, unknown> | null;
  modelIdOverride: string | null;
  proxyIdOverride: string | null;
  /**
   * Caller's per-integration connection picks (the launch override), read off
   * the body ONCE below and carried here. Nothing else on the inline path feeds
   * them to the readiness gate, so without this a `must_choose_connection` 409
   * is inescapable here; and every consumer — both readiness branches and
   * `prepareAndExecuteRun` — must gate on this one value, since a second
   * independent read is how two passes come to disagree about which connection
   * the run uses.
   */
  launchOverrides: LaunchOverrides | null;
  /**
   * The manifest memo this preflight seeded with the PINNED integration
   * versions. Handed to the kickoff (`triggerInlineRun` → `prepareAndExecuteRun`)
   * so the inline path shares ONE memo across preflight and pipeline, exactly
   * as the registered-agent route does; a fresh Map there resolved every pin a
   * second time.
   */
  manifestCache: IntegrationManifestCache;
  /** Readiness warnings — the launch / validate response's `warnings`. */
  warnings: ResolutionFieldError[];
}

type Mode = "fail-fast" | "accumulate";

export async function runInlinePreflight(params: {
  orgId: string;
  spaceId: string;
  actor: Actor;
  body: InlineRunBody;
  mode?: Mode;
  /** The transport must authorize caller-selected sources before readiness reads their metadata. */
  authorizeDependencies: (manifest: AgentManifest) => Promise<void>;
  /**
   * Run-kickoff connect-link relay, honoured on the fail-fast branch
   * only: accumulate mode serves the dry-run validator, which launches nothing
   * and so must not burn a single-use capability nobody will open. See
   * `RUN_CONNECT_OFFERS_HEADER` (`@appstrate/core/run-and-wait-client`).
   */
  connectOffers?: ConnectOfferPolicy | null;
  /** Fail-fast only, like `connectOffers`: the launch 409's `active_in_spaces`. */
  launchSpaces?: LaunchSpacesLookup;
  /**
   * Caller-selected integration versions (`body.dependency_overrides`). Must be
   * the SAME map the kickoff freezes with, so the memo seeded here holds the
   * versions the run will spawn — the platform run route keeps its two seeds
   * in step the same way.
   */
  dependencyOverrides?: Record<string, string> | null;
  noServeWithoutConnection?: boolean;
  /**
   * The run executes on a remote runner (`POST /api/runs/remote`), which has a workspace of its
   * own: no `skill_scripts_need_sandbox`.
   */
  remoteRunner?: true;
}): Promise<InlineRunPreflightResult> {
  const { orgId, spaceId, actor, body, mode = "fail-fast" } = params;

  // In accumulate mode we gather problems from every independent stage and
  // throw once at the end. In fail-fast mode stages throw as soon as they
  // detect a problem. `push` is a pure accumulator; every throw site is
  // explicit so the caller sees which stage raised and with which code/title.
  const accumulated: ValidationFieldError[] = [];
  const push = (errs: ValidationFieldError[]): void => {
    if (errs.length > 0) accumulated.push(...errs);
  };

  // ----- 1. Manifest shape -----
  // Inline agents are ephemeral one-shots, never shown in a catalog, so the
  // AFPS-required `display_name` is pure ceremony here — a missing one is the
  // single most common cause of a needless trigger→retry round-trip for an LLM
  // assembling the manifest. Default it from the manifest `name` before
  // validation so callers never have to supply it. (`author` is already relaxed
  // to optional for local/inline manifests in `@appstrate/core/validation`.)
  const normalizedManifest = defaultInlineDisplayName(body.manifest);
  const validated = validateInlineManifest({
    manifest: normalizedManifest,
    prompt: body.prompt,
    limits: getInlineRunLimits(),
  });
  if (!validated.valid) {
    const entries = validated.errors.map((e) => toFieldError(e, "invalid_inline_manifest"));
    if (mode === "fail-fast") {
      throw new ApiError({
        status: 400,
        code: "invalid_inline_manifest",
        title: "Invalid Inline Manifest",
        detail: validated.errors.join("; "),
        errors: entries,
      });
    }
    push(entries);
  }

  // A parsed manifest is only available when structural validation passed.
  // Later stages that strictly need it (AJV input schema, readiness)
  // are gated on this in accumulate mode; fail-fast has already thrown.
  const manifest = validated.valid ? (validated.manifest as AgentManifest) : undefined;
  if (manifest) await params.authorizeDependencies(manifest);
  const prompt = typeof body.prompt === "string" ? body.prompt : "";

  // ----- 1b. Integration tool/scope selections against each catalog -----
  // The SAME gate publish and import run (`routes/packages.ts`,
  // `bundle-import.ts`). Structural validation accepts any string in
  // `integrations_configuration[id].{tools,scopes}`, so on this surface —
  // the one where the manifest arrives in the request body — an unknown tool,
  // a scope outside the integration's `scope_catalog`, or an unauthorized
  // wildcard reached the run untouched. That is not only a legibility problem:
  // the readiness gate derives an item's `required_scopes` from these very
  // selections (`requiredScopesForAgent`), so a caller could name arbitrary
  // scopes and have the platform relay them as the consent to request.
  //
  // `requireCallableTools` stays OFF: it is the freeze-point rule (publish /
  // import), and an inline agent freezes nothing. The subset checks below are
  // the whole point here.
  //
  // The memo below is what makes those checks judge the PINNED integration
  // versions this run will spawn — `resolveRunIntegrationVersions` is the same
  // resolver the kickoff calls, and the same seeding `resolveRunPreflight` does
  // for the registered-agent path (`run-pipeline.ts`). Unseeded, both this
  // stage and readiness fall through to `packages.draft_manifest`, i.e. they
  // judge the integration AUTHOR'S LIVE DRAFT: an inline run pinning `^1.0.0`
  // and selecting a tool that version exposes was refused with `unknown_tool`
  // because the author had since dropped it from their working copy.
  //
  // Resolved ONCE, before stage 1b, shared with the readiness pass below AND
  // returned so the kickoff reuses it: one resolution per inline run.
  //
  // The result is deliberately ignored, for the reason spelled out in
  // `resolveRunPreflight`: an unsatisfiable pin is a `dependency_unresolved`
  // (422) the kickoff raises on its own, and the ids left unseeded keep the
  // pre-existing draft fallback rather than blanking either verdict.
  const manifestCache: IntegrationManifestCache = new Map();
  if (manifest) {
    await resolveRunIntegrationVersions({
      agentManifest: manifest as unknown as Record<string, unknown>,
      orgId,
      ...(params.dependencyOverrides ? { dependencyOverrides: params.dependencyOverrides } : {}),
      manifestCache,
    });
    const selectionErrors = await validateAgentIntegrationSelections({
      manifest: manifest as unknown as Record<string, unknown>,
      orgId,
      toolPolicySpaceId: spaceId,
      manifestCache,
    });
    if (selectionErrors.length > 0) {
      if (mode === "fail-fast") throw validationFailed(selectionErrors);
      push(selectionErrors);
    }
  }

  // ----- 1c. `connection_overrides` keys against the declared integrations -----
  // A refused key is left out of readiness: it names no declared integration, and the 400 above reports it.
  let readinessOverrides = body.connection_overrides;
  if (manifest) {
    const refusals = connectionOverrideRefusals(
      manifest as unknown as Record<string, unknown>,
      body.connection_overrides,
    );
    if (refusals.length > 0) {
      if (mode === "fail-fast") throw refusals[0]!.error;
      push(refusals.map((r) => r.item));
      const refused = new Set(refusals.map((r) => r.key));
      readinessOverrides = Object.fromEntries(
        Object.entries(body.connection_overrides ?? {}).filter(([key]) => !refused.has(key)),
      );
    }
  }

  const modelIdOverride = body.modelId ?? null;
  const proxyIdOverride = body.proxyId ?? null;
  const launchOverrides = toLaunchOverrides(body.connection_overrides, "run_override");

  // ----- 2. input against manifest schema (AJV) -----
  // Prompt validation is delegated entirely to agent readiness (stage 3).
  // Only `input` is validated here, since readiness has no notion of run
  // input. An inline agent runs on an ephemeral shadow package with no
  // `space_packages` row, so the only layer below the caller's input
  // is the manifest's own author defaults.
  const callerInput =
    body.input && typeof body.input === "object" && !Array.isArray(body.input)
      ? (body.input as Record<string, unknown>)
      : null;

  // With no schema there is nothing to resolve, and an input-less inline run
  // stays `null` so the runner records "no input" rather than an empty map.
  let effectiveInput = callerInput;

  if (manifest) {
    const inputSchema = manifest.input?.schema;
    if (inputSchema) {
      const schema = asJSONSchemaObject(inputSchema);
      // Resolve ONCE and validate that same value: validating the resolved
      // input while returning the raw one is how a required field satisfied
      // only by an author `default` passes the gate and reaches the runner
      // absent.
      effectiveInput = resolveEffectiveInput({
        schema,
        overlay: { origin: "input", values: callerInput ?? undefined },
      });
      const iv = validateInput(effectiveInput, schema);
      if (!iv.valid) {
        const entries: ValidationFieldError[] = iv.errors.map((e) => ({
          field: e.field ? `input.${e.field}` : "input",
          code: "invalid_input",
          title: "Invalid Input",
          message: e.message,
        }));
        if (mode === "fail-fast") throw validationFailed(entries);
        push(entries);
      }
    }
  }

  // ----- 3. Agent readiness -----
  // This stage requires a parsed manifest. In accumulate mode, skip cleanly
  // when structural validation failed — the manifest-shape errors already
  // explain why. Fail-fast has thrown long before reaching here.
  let warnings: ResolutionFieldError[] = [];
  if (manifest) {
    const probeAgent = buildShadowLoadedPackage(generateShadowPackageId(), manifest, prompt);
    const readinessLaunch = toLaunchOverrides(readinessOverrides, "run_override");

    // Readiness is the single source of truth for prompt emptiness — stage 1's
    // structural check only covers prompt type and byte size, not emptiness.
    // Fail-fast throws the first readiness error; accumulate folds every
    // readiness entry into the shared accumulator.
    if (mode === "fail-fast") {
      warnings = await validateAgentReadiness({
        agent: probeAgent,
        // An inline run executes its posted definition, recorded as the draft.
        versionRef: VERSION_SELECTOR_DRAFT,
        orgId,
        spaceId,
        actor,
        manifestCache,
        ...(readinessLaunch ? { launchOverrides: readinessLaunch } : {}),
        ...(params.connectOffers ? { connectOffers: params.connectOffers } : {}),
        ...(params.launchSpaces ? { launchSpaces: params.launchSpaces } : {}),
        noServeWithoutConnection: params.noServeWithoutConnection,
      });
    } else {
      const readiness = await collectAgentReadiness({
        agent: probeAgent,
        orgId,
        spaceId,
        actor,
        manifestCache,
        ...(readinessLaunch ? { launchOverrides: readinessLaunch } : {}),
      });
      push(readiness.errors);
      warnings = readiness.warnings;
    }
    if (!params.remoteRunner) {
      warnings = [
        ...warnings,
        ...(await skillScriptWarnings({
          agentManifest: manifest as Record<string, unknown>,
          orgId,
          dependencyOverrides: params.dependencyOverrides ?? null,
          manifestCache,
        })),
      ];
    }
  }

  if (mode === "accumulate" && accumulated.length > 0) {
    throw validationFailed(accumulated);
  }

  // Guaranteed non-null: accumulate mode throws above when manifest is
  // missing (structural errors were collected), and fail-fast throws at
  // stage 1 before reaching this point. If we ever land here it means a
  // structural failure produced zero error messages — a real bug. Log it
  // so the regression is diagnosable rather than masked behind a 500.
  if (!manifest) {
    logger.error("preflight invariant broken: reached return without a parsed manifest", {
      orgId,
      spaceId,
      mode,
      accumulated: accumulated.length,
    });
    throw internalError();
  }

  return {
    manifest,
    prompt,
    effectiveInput,
    modelIdOverride,
    proxyIdOverride,
    launchOverrides,
    manifestCache,
    warnings,
  };
}

/**
 * Parse an inline-manifest error string into a field entry. `validateInlineManifest`
 * already prefixes paths with `manifest.`, so no extra prefix is needed here.
 */
function toFieldError(raw: string, code: string): ValidationFieldError {
  return parsePathMessage(raw, { code, title: "Invalid Inline Manifest" });
}

/**
 * Return a shallow copy of an inline manifest with `display_name` filled from
 * `name` when it is absent or blank. Non-object inputs pass through untouched so
 * the downstream shape validation still reports them. Pure (no mutation of the
 * caller's object) so the original request body stays intact.
 */
function defaultInlineDisplayName(manifest: unknown): unknown {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return manifest;
  const m = manifest as Record<string, unknown>;
  const current = typeof m.display_name === "string" ? m.display_name.trim() : "";
  if (current) return manifest;
  const name = typeof m.name === "string" ? m.name : "";
  // Strip a leading `@scope/` for a friendlier label; fall back to a constant.
  const label = name.replace(/^@[^/]+\//, "").trim() || "Inline agent";
  return { ...m, display_name: label };
}
