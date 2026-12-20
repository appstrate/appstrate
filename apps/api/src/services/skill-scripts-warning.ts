// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The launch warning `skill_scripts_need_sandbox`: a skill of the agent ships scripts
 * (a `scripts/` directory) and no integration the agent declares gives the run a workspace to
 * execute them in ({@link providesWorkspace}). The run starts; the skill's text is still read,
 * its scripts are not run. Judged on the skill version the run would bundle.
 */

import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { providesWorkspace, type RunLaunchWarningCode } from "@appstrate/core/integration";
import type { ResolutionFieldError } from "../lib/errors.ts";
import { asRecord } from "@appstrate/core/safe-json";
import { getErrorMessage } from "@appstrate/core/errors";
import { createCache } from "@appstrate/core/cache";
import { logger } from "../lib/logger.ts";
import { fetchIntegrationManifest, type IntegrationManifestCache } from "./integration-service.ts";
import { RunPackageCatalog } from "./run-launcher/run-package-catalog.ts";

const SKILL_SCRIPTS_NEED_SANDBOX: RunLaunchWarningCode = "skill_scripts_need_sandbox";
const SCRIPTS_DIR = "scripts/";

/**
 * Whether a published skill version ships scripts, by `<identity>#<integrity>`: a version's bytes
 * never change, so its archive is read once per process. A draft is never kept.
 */
const shipsScriptsByVersion = createCache<boolean>({
  name: "skill-ships-scripts",
  ttlMs: 24 * 60 * 60 * 1000,
  max: 5_000,
});

export async function skillScriptWarnings(params: {
  agentManifest: Record<string, unknown>;
  orgId: string;
  /** The run's `dependency_overrides`, so a skill pinned to its draft is judged on it. */
  dependencyOverrides: Record<string, string> | null;
  manifestCache?: IntegrationManifestCache;
}): Promise<ResolutionFieldError[]> {
  const skills = Object.entries(
    asRecord(asRecord(params.agentManifest.dependencies).skills) as Record<string, string>,
  );
  if (skills.length === 0) return [];

  const integrations = await Promise.all(
    parseManifestIntegrations(params.agentManifest).map((entry) =>
      fetchIntegrationManifest(entry.id, params.manifestCache),
    ),
  );
  if (integrations.some((result) => result.ok && providesWorkspace(result.manifest))) return [];

  const catalog = new RunPackageCatalog({
    orgId: params.orgId,
    dependencyOverrides: params.dependencyOverrides,
    integrationVersions: {},
    forExecution: false,
  });
  const shipsScripts = async (skillId: string, range: string): Promise<boolean> => {
    try {
      // A skill that does not resolve is readiness's `missing_skill`, not this warning.
      const resolved = await catalog.resolve(skillId, range, "skills");
      if (!resolved) return false;
      const read = async () =>
        [...(await catalog.fetch(resolved.identity)).files.keys()].some((path) =>
          path.startsWith(SCRIPTS_DIR),
        );
      return resolved.integrity
        ? await shipsScriptsByVersion.get(`${resolved.identity}#${resolved.integrity}`, read)
        : await read();
    } catch (err) {
      // One the bundle cannot be built from is refused when the run builds it; a warning never
      // turns a launch into a failure of its own.
      logger.warn("skill scripts check skipped: skill unreadable", {
        skillId,
        error: getErrorMessage(err),
      });
      return false;
    }
  };
  const verdicts = await Promise.all(
    skills.map(async ([skillId, range]) => ({
      skillId,
      shipsScripts: await shipsScripts(skillId, range),
    })),
  );
  const warnings: ResolutionFieldError[] = verdicts
    .filter((verdict) => verdict.shipsScripts)
    .map(({ skillId }) => ({
      field: `skills.${skillId}`,
      code: SKILL_SCRIPTS_NEED_SANDBOX,
      message: `Skill '${skillId}' ships scripts, and no integration the agent declares gives the run a workspace to execute them in (declare @appstrate/sandbox). The run starts; the skill's scripts are unavailable to it.`,
    }));
  return warnings;
}
