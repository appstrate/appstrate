// SPDX-License-Identifier: Apache-2.0

/**
 * Inline runs (`POST /api/runs/inline`): what their prompt and `context_files` may name, and the
 * launch of one over its shadow package (`inline-shadow-package.ts`) through the run pipeline.
 */

import type { RunTreeLaunch } from "./run-tree.ts";
import type { LaunchOrigin } from "@appstrate/core/module";
import type { AgentManifest } from "../types/index.ts";
import type { Actor } from "../lib/actor.ts";
import type { InlineRunPreflightResult } from "./inline-run-preflight.ts";
import {
  buildShadowLoadedPackage,
  deleteOrphanShadowPackage,
  insertShadowPackage,
} from "./inline-shadow-package.ts";
import { collectMountedFileIds, type ParsedInput } from "./input-parser.ts";
import { prepareAndExecuteRun } from "./run-pipeline.ts";
import { assertExplicitModelExists } from "./org-models.ts";
import type { RunSize } from "@appstrate/db/schema";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { fileUri, extractFileIdsFromText, isFileUri, parseFileUri } from "@appstrate/core/file-uri";
import { asJSONSchemaObject, type JSONSchemaObject } from "@appstrate/core/form";
import { invalidRequest, validationFailed, type ResolutionFieldError } from "../lib/errors.ts";
import { assertRunCapacityReady } from "./orchestrator/agent-runtime-readiness.ts";

/**
 * Reject an inline run whose model-authored `prompt` references `appfile://`
 * URIs the run cannot actually read.
 *
 * A run only receives a file when the manifest declares a file input field
 * AND the `appfile://` URI is passed through the top-level `input` in THAT
 * field — the platform then streams the file into the workspace under
 * `files/` (where `packages/runner-pi/src/workspace-files.ts` places a run's input files). An `appfile://`
 * URI merely pasted into the sub-agent's prompt text — or dropped into a
 * non-file input field — is inert: the runtime has no way to fetch it, so the
 * run launches against dead URIs and the sub-agent silently sees nothing. The chat model has been observed doing exactly this.
 * Fail loudly with a recoverable 400 that names the offending URIs and the exact
 * fix, so the chat model self-corrects (its prompt already retries recoverable
 * field-validation errors) instead of shipping silent garbage.
 *
 * The covered set is therefore the mounted file ids only —
 * `collectMountedFileIds`, which walks the DECLARED file fields
 * (`format:"uri"` + `contentMediaType`) via the same `collectFileRefs` logic the
 * consume path uses — not every `appfile://` string anywhere in the input JSON.
 * A URI in a plain string field counts as uncovered because it never mounts.
 *
 * `appfile://` only, by design: this runs AFTER `parseRequestInput`, which has
 * already rewritten any `upload://` input to a fresh `appfile://` id the model
 * never saw — so a symmetric `upload://` prompt-vs-input comparison would
 * false-positive on a correctly-declared upload field. There is also no
 * core-level canonical `upload://` text-scanner to reuse (the upload parser
 * lives in the apps/api uploads service), and the observed live failure is
 * `appfile://` URIs. Pure — exported for unit tests.
 */
export function assertPromptFilesCoveredByInput(
  prompt: string,
  input: unknown,
  inputSchema: JSONSchemaObject | undefined,
): void {
  const uncovered = uncoveredPromptFileIds(prompt, input, inputSchema);
  if (uncovered.length === 0) return;
  throw promptFilesNotMountedError(uncovered);
}

/**
 * The `appfile://` ids a prompt names that the resolved input does NOT mount.
 * Pure, no I/O — the detection primitive behind
 * {@link assertPromptFilesCoveredByInput}.
 */
function uncoveredPromptFileIds(
  prompt: string,
  input: unknown,
  inputSchema: JSONSchemaObject | undefined,
): string[] {
  const promptIds = extractFileIdsFromText(prompt);
  if (promptIds.length === 0) return [];
  const covered = collectMountedFileIds(inputSchema, input);
  return promptIds.filter((id) => !covered.has(id));
}

/** The recoverable 400 for prompt-named files the run cannot be given. */
function promptFilesNotMountedError(fileIds: readonly string[]): Error {
  return validationFailed([
    {
      field: "prompt",
      code: "file_uri_in_prompt",
      title: "File URI In Prompt",
      message:
        "The run prompt references appfile:// URIs the caller cannot read, so they cannot be " +
        "mounted into the run. Pass only appfile:// URIs you have access to — either in " +
        "`context_files` or through a file input field declared in manifest.input.schema " +
        '({"type":"string","format":"uri","contentMediaType":"<mime>"}). Unresolvable: ' +
        fileIds.map(fileUri).join(", "),
    },
  ]);
}

// ---------------------------------------------------------------------------
// Reserved context-files field (fan-in by reference)
// ---------------------------------------------------------------------------

/**
 * Reserved input-field name the platform synthesizes on an INLINE manifest to
 * mount caller-named `appfile://` URIs into the run's `files/` directory.
 *
 * Reserved means: a caller-supplied manifest (or input) that already declares it
 * is rejected with a 400 rather than silently overwritten — the platform owns
 * this name. Inline only: a cataloged agent's `input.schema` is a versioned
 * contract and is never rewritten.
 */
export const CONTEXT_FILES_FIELD = "_context_files";

/**
 * The synthesized property. The wildcard media range on `contentMediaType` is
 * what makes the field a FILE field for the whole platform: `isFileField`
 * (`@appstrate/afps-shared/file-field`) only tests `contentMediaType != null` and
 * never inspects the value, so the wildcard needs zero changes to the shared
 * predicate or to any of its consumers (SchemaForm, apps/api, afps-runtime). A
 * fan-in mixes json/md/csv/… so no single media type would do, and nothing
 * downstream compares an `appfile://` input's real MIME against the declared
 * `contentMediaType` (the magic-byte sniff covers `upload://` and `data:` only;
 * `validateInput` excludes file fields from AJV entirely).
 */
function contextFilesProperty(): Record<string, unknown> {
  return {
    type: "array",
    description: "Platform-managed: appfile:// URIs mounted read-only into ./files/ for this run.",
    items: { type: "string", format: "uri", contentMediaType: "*/*" },
  };
}

/**
 * Reject a caller-supplied inline manifest / input that uses the reserved
 * {@link CONTEXT_FILES_FIELD} name. Never overwrite caller data silently —
 * a collision is a 400 the caller can act on by renaming their field.
 */
export function assertContextFilesFieldAvailable(manifest: unknown, input: unknown): void {
  const properties = manifestInputProperties(manifest);
  if (properties && CONTEXT_FILES_FIELD in properties) {
    throw invalidRequest(
      `'${CONTEXT_FILES_FIELD}' is a reserved input field name — rename the property in ` +
        "manifest.input.schema and pass your appfile:// URIs in `context_files` instead.",
      `manifest.input.schema.properties.${CONTEXT_FILES_FIELD}`,
    );
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    if (CONTEXT_FILES_FIELD in (input as Record<string, unknown>)) {
      throw invalidRequest(
        `'${CONTEXT_FILES_FIELD}' is a reserved input field name — pass your appfile:// ` +
          "URIs in the top-level `context_files` argument instead.",
        `input.${CONTEXT_FILES_FIELD}`,
      );
    }
  }
}

/**
 * The `properties` map of an inline manifest's input schema, when it has one.
 * Takes `unknown` so the reserved-name guard can run against a raw request
 * manifest (the validate endpoint) as well as a parsed one.
 */
function manifestInputProperties(manifest: unknown): Record<string, unknown> | undefined {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return undefined;
  const input = (manifest as { input?: unknown }).input;
  if (!input || typeof input !== "object") return undefined;
  const schema = (input as { schema?: unknown }).schema;
  if (!schema || typeof schema !== "object") return undefined;
  const properties = (schema as { properties?: unknown }).properties;
  return properties && typeof properties === "object" && !Array.isArray(properties)
    ? (properties as Record<string, unknown>)
    : undefined;
}

/** Result of {@link injectContextFiles}. */
interface ContextFilesInjection {
  /** Manifest with the reserved field declared. Unchanged when there is nothing to mount. */
  manifest: AgentManifest;
  /**
   * Input patch to merge into the request input (`parseRequestInput`'s
   * `injectedInput`). `undefined` when there is nothing to mount.
   */
  inputPatch: Record<string, unknown> | undefined;
}

/**
 * THE single synthesis point for context files (B2): the caller's explicit
 * `context_files` argument reduces to one list of `appfile://` URIs, so
 * there is exactly one place that knows the field shape.
 *
 * Declaring the field is all the work: from here the URIs travel the NORMAL
 * file-ref path (`collectFileRefs` → `resolveFilesAcrossSpaces` ACL → byte/count caps
 * → stream into the run-workspace storage prefix `{runId}/files/` →
 * `file_links`), and the platform prompt announces them like any other input
 * file. Nothing is mounted by a side path, so nothing can be mounted
 * unannounced or unchecked.
 *
 * Pure: returns a shallow-copied manifest, never mutates the caller's.
 */
export function injectContextFiles(
  manifest: AgentManifest,
  uris: readonly string[],
): ContextFilesInjection {
  // Dedupe by file id — the same file reachable through both entry
  // paths must be streamed (and counted against the caps) exactly once.
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const uri of uris) {
    const id = parseFileUri(uri);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(fileUri(id));
  }
  if (unique.length === 0) return { manifest, inputPatch: undefined };

  const schema = (manifest.input?.schema ?? {}) as Record<string, unknown>;
  const properties = manifestInputProperties(manifest) ?? {};
  const nextManifest: AgentManifest = {
    ...manifest,
    input: {
      ...manifest.input,
      schema: {
        ...schema,
        type: "object",
        properties: { ...properties, [CONTEXT_FILES_FIELD]: contextFilesProperty() },
      },
    },
  } as AgentManifest;

  return { manifest: nextManifest, inputPatch: { [CONTEXT_FILES_FIELD]: unique } };
}

/**
 * Normalize the caller's `context_files` argument into `appfile://` URIs.
 * Rejects anything that is not an `appfile://` URI with a 400 naming the
 * offending entry — an `upload://`/`https://` value would otherwise be mounted
 * under a contract that only promises durable, ACL-checked files.
 */
export function normalizeContextFileUris(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw invalidRequest("`context_files` must be an array of appfile:// URIs", "context_files");
  }
  return value.map((entry) => {
    if (!isFileUri(entry)) {
      throw invalidRequest(
        "`context_files` entries must be appfile:// URIs (typically taken from a previous " +
          `run's files result) — got ${JSON.stringify(entry)}`,
        "context_files",
      );
    }
    return entry;
  });
}

/**
 * Trigger an inline agent run end-to-end: insert the shadow package and fire
 * the pipeline. The route owns the earlier stages — `runInlinePreflight`
 * (manifest shape, input, readiness) then `parseRequestInput` (file fields
 * resolved through the SAME parser as `POST /agents/:scope/:name/run`:
 * `upload://` / `appfile://` / inline `data:` URIs are ACL-checked, capped,
 * and streamed into the pre-minted `runId`'s workspace) — so inline and
 * cataloged runs share one input contract.
 *
 * Throws `ApiError` on validation / pipeline failures (same shape the route
 * already emits). Infrastructure errors bubble as-is so the caller's error
 * handler can surface them as 5xx.
 */
export async function triggerInlineRun(params: {
  orgId: string;
  spaceId: string;
  actor: Actor | null;
  /** Whose personal model credentials may serve the run (the route's `requestPayerUserId(c)`). */
  payerUserId: string | null;
  /** Pre-minted run id — input files already live in its workspace namespace. */
  runId: string;
  /** Preflight result the route computed BEFORE streaming any input file. */
  preflight: InlineRunPreflightResult;
  /** Parsed run input (file fields resolved) from `parseRequestInput`. */
  parsed: ParsedInput;
  apiKeyId?: string;
  /** The generation settings and size of the run launching this one, as stored defaults. */
  generationConfig?: ModelGenerationSettings | null;
  runSize?: RunSize | null;
  /** The dependencies run from their working copy: those the preflight was given. */
  dependencyOverrides?: Record<string, string>;
  /** What launched the run in-process (`dispatchOrigin`). */
  launchOrigin?: LaunchOrigin;
  /** Set when the run's parent launched it with `start_run` (`run-tree-launch.ts`). */
  runTree?: RunTreeLaunch;
  /** W3C `traceparent` of the spawning request — the parent of the run's execution span. */
  traceparent?: string;
}): Promise<{ runId: string; packageId: string; warnings: ResolutionFieldError[] }> {
  // Before the shadow package below: nothing may be written while run capacity is starting.
  assertRunCapacityReady();
  const {
    orgId,
    spaceId,
    actor,
    payerUserId,
    runId,
    preflight,
    parsed,
    apiKeyId,
    generationConfig,
    runSize,
    dependencyOverrides,
    launchOrigin,
    runTree,
    traceparent,
  } = params;
  const { manifest, prompt, modelIdOverride, launchOverrides } = preflight;

  // `parseRequestInput` already collapses an effectively-empty input to
  // `undefined`; map that to NULL so an input-less inline run persists
  // `runs.input` as SQL NULL — the same representation the agent route uses.
  const effectiveInput = parsed.input ?? null;

  // Reject BEFORE any durable side effect (shadow row, pipeline) when the
  // model-authored prompt names appfile:// URIs that the resolved input does
  // not mount — a recoverable 400 the chat model can act on. The manifest's
  // input schema tells the guard which fields actually mount a file.
  const inputSchema = manifest.input?.schema
    ? asJSONSchemaObject(manifest.input.schema)
    : undefined;
  assertPromptFilesCoveredByInput(prompt, effectiveInput, inputSchema);

  // Reject an unknown/malformed explicit `modelId` with a clean 404 before we
  // mint a shadow package — avoids both a leaked shadow row and the downstream
  // uuid-cast crash.
  await assertExplicitModelExists(orgId, modelIdOverride);

  // ----- Insert shadow row (now that we know the manifest is valid). -----
  const createdBy = actor?.type === "user" ? actor.id : null;
  const shadowId = await insertShadowPackage({ orgId, createdBy, manifest, prompt });
  const shadowAgent = buildShadowLoadedPackage(shadowId, manifest, prompt);

  // ----- Fire the pipeline. -----
  let warnings: ResolutionFieldError[];
  try {
    warnings = await prepareAndExecuteRun({
      runId,
      agent: shadowAgent,
      orgId,
      actor,
      payerUserId,
      input: effectiveInput,
      // File metadata for prompt context — the file bytes were already
      // streamed into the run workspace by `parseRequestInput`.
      files: parsed.uploadedFiles,
      // Staged uploads to materialize into durable `files` rows after the
      // run row exists (input already rewritten to `appfile://` ids).
      pendingFiles: parsed.pendingFiles,
      // `appfile://` inputs to protect via `file_links` (chaining).
      consumedFileIds: parsed.consumedFiles?.map((file) => file.id),
      modelIds: modelIdOverride ? [modelIdOverride] : [],
      generationConfig,
      generationConfigOverride: parsed.generationConfigOverride ?? null,
      runSize,
      spaceId,
      apiKeyId,
      ...(dependencyOverrides && Object.keys(dependencyOverrides).length > 0
        ? { dependencyOverrides }
        : {}),
      launchOrigin,
      ...(runTree ? { runTree } : {}),
      launchOverrides,
      traceparent,
      // The preflight's own memo, already seeded with the PINNED integration
      // manifests — the pipeline must not resolve them a second time.
      manifestCache: preflight.manifestCache,
    });
  } catch (err) {
    await deleteOrphanShadowPackage(shadowId);
    throw err;
  }

  return { runId, packageId: shadowId, warnings: [...preflight.warnings, ...warnings] };
}
