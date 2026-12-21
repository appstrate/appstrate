// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Derive {@link PlatformPromptOptions} from a {@link Bundle} alone.
 *
 * The bundle is self-describing — its root package holds the prompt
 * template + input/output schemas, and every non-root package
 * declares its own `type` (skill / integration) in its
 * manifest. That is enough to compute every section of the platform
 * preamble that does not require live platform state (DB, sidecar,
 * credentials).
 *
 * Callers pass an {@link ExecutionContext} for state/memories/history
 * and an {@link overrides} bag for platform-specific fields:
 *
 *   - `platformName`: display name in `## System`
 *   - `uploads`: only the platform can enumerate these (DB-backed)
 *   - any other field to override the bundle-derived value verbatim
 *
 * The reading tool a host passes picks the form of the prompt: no sandbox, a
 * sandbox reached through tools, or, with none, the user's own machine
 * (`appstrate run`). The bundle-derived sections are the same in every form.
 */

import type { Bundle } from "./types.ts";
import type { ExecutionContext } from "../types/execution-context.ts";
import type {
  PlatformPromptIntegration,
  PlatformPromptOptions,
  PlatformPromptSchema,
} from "./platform-prompt.ts";
import { PI_INTEGRATIONS_DIR, PI_SKILLS_DIR } from "./workspace-layout.ts";
import { integrationDocUri, skillsFromBundle } from "./bundle-resources.ts";
import { readIntegrationRefs } from "../resolvers/integration-api-call.ts";
import { resolvePackageRef } from "../resolvers/bundle-adapter.ts";
import { readDeclaredOutputSchema } from "@appstrate/afps-shared/output-schema";

/** Plain-object narrowing used throughout the helper. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Extract `prompt.md` bytes from the bundle root as UTF-8 text. */
function readRootPromptTemplate(bundle: Bundle): string {
  const root = bundle.packages.get(bundle.root);
  const bytes = root?.files.get("prompt.md");
  return bytes ? new TextDecoder().decode(bytes) : "";
}

/** Read `manifest.timeout` (seconds) from the root package if declared. */
function readTimeoutSeconds(bundle: Bundle): number | undefined {
  const root = bundle.packages.get(bundle.root);
  const v = (root?.manifest as Record<string, unknown> | undefined)?.["timeout"];
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * Extract the inner JSON Schema of the AFPS `input` wrapper
 * (`{ schema, file_constraints?, ui_hints?, … }`), or `undefined`.
 */
function readInputSchema(
  manifest: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const section = manifest?.["input"];
  if (!isPlainObject(section)) return undefined;
  const schema = section["schema"];
  return isPlainObject(schema) ? schema : undefined;
}

/** Narrow a loose schema shape to the minimal `{properties?, required?}`. */
function asPromptSchema(
  schema: Record<string, unknown> | undefined,
): PlatformPromptSchema | undefined {
  if (!schema) return undefined;
  const out: PlatformPromptSchema = {};
  if (isPlainObject(schema["properties"])) {
    out.properties = schema["properties"] as Record<string, unknown>;
  }
  if (Array.isArray(schema["required"])) {
    out.required = (schema["required"] as unknown[]).filter(
      (v): v is string => typeof v === "string",
    );
  }
  return out;
}

/**
 * One catalog entry per integration the ROOT manifest declares, in
 * declaration order: a member pulled in by a skill is not the agent's.
 * The member is found by the rule the `api_call` wiring uses; when the
 * bundle carries it, it adds `description` and the `location` of its
 * `INTEGRATION.md` (`locate`; by default the path the runner materialises it
 * at under {@link PI_INTEGRATIONS_DIR}). A declared integration without a member
 * (skipped as optional) still yields `{ id }`, so a host can list an
 * integration it started even when its doc is not in the bundle.
 */
export function integrationsFromBundle(
  bundle: Bundle,
  locate: (integrationId: string) => string = (id) => `${PI_INTEGRATIONS_DIR}/${id}/INTEGRATION.md`,
): PlatformPromptIntegration[] {
  return readIntegrationRefs(bundle).map((ref) => {
    const entry: PlatformPromptIntegration = { id: ref.name };
    const pkg = resolvePackageRef(bundle, ref);
    if (!pkg) return entry;
    const description = (pkg.manifest as Record<string, unknown>)["description"];
    if (typeof description === "string") entry.description = description;
    if (pkg.files.has("INTEGRATION.md")) {
      entry.location = locate(ref.name);
    }
    return entry;
  });
}

export type BuildPlatformPromptInputsOverrides = Partial<
  Omit<PlatformPromptOptions, "context" | "integrations" | "noSandbox" | "sandbox">
> & {
  /**
   * Ids of the integrations this run actually starts. The catalog lists
   * the bundle's integrations whose id is in this set; absent, it lists none.
   */
  availableIntegrationIds?: Iterable<string>;
  /**
   * The run has no sandbox, and this tool reads a document by URI: the prompt
   * takes its no-sandbox form, with the bundle's skills and integration docs
   * located by their URI (`bundle-resources.ts`).
   */
  noSandboxReadTool?: string;
  /**
   * The run's workspace is a sandbox the loop reaches through its tools, and
   * this tool reads one of its files: the prompt takes its sandbox form, with
   * the bundle's skills and integration docs located by their path in the
   * workspace, where the run places them. Exclusive with `noSandboxReadTool`.
   */
  sandboxReadTool?: string;
  /**
   * The run's workspace is a sandbox the loop reaches through its tools, of
   * which the agent selected none that reads a file, and this tool reads a
   * document by URI: the prompt takes its sandbox form, with the bundle's
   * skills and integration docs located by their URI. Exclusive with the two
   * above.
   */
  sandboxUriReadTool?: string;
};

/**
 * Derive a fully-populated {@link PlatformPromptOptions} from a bundle
 * plus an execution context, with optional overrides for platform-
 * dependent fields. The returned object is ready to pass straight to
 * `renderPlatformPrompt`.
 *
 * Behaviour:
 *   - Bundle-derived fields are overridden **verbatim** when present in
 *     `overrides`.
 *   - `context` is always the caller's; the bundle never overrides it.
 *   - `integrations` is {@link integrationsFromBundle} restricted to
 *     `overrides.availableIntegrationIds` (none when absent).
 *   - Absent overrides leave bundle-derived defaults in place.
 */
export function buildPlatformPromptInputs(
  bundle: Bundle,
  context: ExecutionContext,
  overrides: BuildPlatformPromptInputsOverrides = {},
): PlatformPromptOptions {
  const root = bundle.packages.get(bundle.root);
  const rootManifest = root?.manifest as Record<string, unknown> | undefined;

  const {
    availableIntegrationIds,
    noSandboxReadTool,
    sandboxReadTool,
    sandboxUriReadTool,
    ...promptOverrides
  } = overrides;
  const readTools = [noSandboxReadTool, sandboxReadTool, sandboxUriReadTool];
  if (readTools.filter((tool) => tool !== undefined).length > 1) {
    throw new Error(
      "buildPlatformPromptInputs: `noSandboxReadTool`, `sandboxReadTool` and `sandboxUriReadTool` are exclusive",
    );
  }
  const byUri = noSandboxReadTool !== undefined || sandboxUriReadTool !== undefined;
  const available = new Set(availableIntegrationIds ?? []);

  const inputSchema = asPromptSchema(readInputSchema(rootManifest));
  const outputSchema = readDeclaredOutputSchema(rootManifest);

  const derived: PlatformPromptOptions = {
    template: readRootPromptTemplate(bundle),
    context,
    ...(readTimeoutSeconds(bundle) !== undefined
      ? { timeoutSeconds: readTimeoutSeconds(bundle)! }
      : {}),
    integrations: integrationsFromBundle(bundle, byUri ? integrationDocUri : undefined).filter(
      (integ) => available.has(integ.id),
    ),
    ...(noSandboxReadTool !== undefined
      ? { noSandbox: { readTool: noSandboxReadTool, skills: skillsFromBundle(bundle) } }
      : {}),
    ...(sandboxReadTool !== undefined
      ? {
          sandbox: {
            readTool: sandboxReadTool,
            skills: skillsFromBundle(bundle, (id, file) => `${PI_SKILLS_DIR}/${id}/${file}`),
          },
        }
      : {}),
    ...(sandboxUriReadTool !== undefined
      ? {
          sandbox: {
            readTool: sandboxUriReadTool,
            skills: skillsFromBundle(bundle),
            documentsByUri: true as const,
          },
        }
      : {}),
    ...(inputSchema ? { inputSchema } : {}),
    ...(outputSchema ? { outputSchema } : {}),
  };

  // Apply overrides verbatim. Undefined override values are ignored so
  // callers can opt into "use derived" by simply omitting the key.
  const merged: PlatformPromptOptions = { ...derived };
  for (const [key, value] of Object.entries(promptOverrides) as Array<
    [keyof PlatformPromptOptions, unknown]
  >) {
    if (value === undefined) continue;
    (merged as unknown as Record<string, unknown>)[key] = value;
  }

  return merged;
}
