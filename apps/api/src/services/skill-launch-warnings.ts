// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The launch warnings of a runnable agent (`RUN_LAUNCH_WARNING_CODES`): those about its skills are
 * judged on the versions the run bundles.
 */

import { skillsFromBundle, type Bundle } from "@appstrate/afps-runtime/bundle";
import { decodeSkillMarkdown } from "@appstrate/afps-shared/companion-files";
import { parseManifestIntegrations, parseManifestSkills } from "@appstrate/core/dependencies";
import { providesWorkspace, type RunLaunchWarningCode } from "@appstrate/core/integration";
import type { ResolutionFieldError } from "../lib/errors.ts";
import type { LoadedPackage } from "../types/index.ts";
import { getErrorMessage } from "@appstrate/core/errors";
import { createCache } from "@appstrate/core/cache";
import { DEFAULT_CONTEXT_WINDOW, estimateTokens } from "@appstrate/core/token-budget";
import { logger } from "../lib/logger.ts";
import { fetchIntegrationManifest, type IntegrationManifestCache } from "./integration-service.ts";
import { resolveModelCascade } from "./org-models.ts";
import { RunPackageCatalog } from "./run-launcher/run-package-catalog.ts";
import { timeoutLaunchWarnings } from "./run-limits.ts";

const SKILL_SCRIPTS_NEED_SANDBOX: RunLaunchWarningCode = "skill_scripts_need_sandbox";
const SKILLS_FILL_CONTEXT: RunLaunchWarningCode = "skills_fill_context";
const SCRIPTS_DIR = "scripts/";
const LOADED_SKILLS_SHARE = 1 / 4;

interface SkillFacts {
  shipsScripts: boolean;
  /** Of its `SKILL.md`. */
  tokens: number;
}

/** By `<identity>#<integrity>`: a published version's bytes never change. A draft is never kept. */
const factsByVersion = createCache<SkillFacts>({
  name: "skill-launch-facts",
  ttlMs: 24 * 60 * 60 * 1000,
  max: 5_000,
});

/** What a run launched with `dependencyOverrides` would bundle of each skill; `null`: unreadable. */
function skillFactsReader(params: {
  orgId: string;
  dependencyOverrides: Record<string, string> | null;
}): (skillId: string, range: string) => Promise<SkillFacts | null> {
  const catalog = new RunPackageCatalog({
    ...params,
    integrationVersions: {},
    forExecution: false,
  });
  return async (skillId, range) => {
    try {
      // A skill that does not resolve is readiness's `missing_skill`, not a warning of its own.
      const resolved = await catalog.resolve(skillId, range, "skills");
      if (!resolved) return null;
      const read = async (): Promise<SkillFacts> => {
        const { files } = await catalog.fetch(resolved.identity);
        const doc = files.get("SKILL.md");
        return {
          shipsScripts: [...files.keys()].some((path) => path.startsWith(SCRIPTS_DIR)),
          tokens: doc ? estimateTokens(decodeSkillMarkdown(doc)) : 0,
        };
      };
      return resolved.integrity
        ? await factsByVersion.get(`${resolved.identity}#${resolved.integrity}`, read)
        : await read();
    } catch (err) {
      // Refused where the run's bundle is built.
      logger.warn("skill launch checks skipped: skill unreadable", {
        skillId,
        error: getErrorMessage(err),
      });
      return null;
    }
  };
}

/** What the platform warns of a run it hosts; a remote runner has its own workspace and time. */
export async function hostedLaunchWarnings(params: {
  agent: LoadedPackage;
  orgId: string;
  dependencyOverrides: Record<string, string> | null;
  manifestCache: IntegrationManifestCache;
}): Promise<ResolutionFieldError[]> {
  const { agent, ...rest } = params;
  const agentManifest = agent.manifest as Record<string, unknown>;
  return [
    ...timeoutLaunchWarnings(agent.manifest),
    ...(await skillScriptWarnings({ agentManifest, ...rest })),
  ];
}

async function skillScriptWarnings(params: {
  agentManifest: Record<string, unknown>;
  orgId: string;
  dependencyOverrides: Record<string, string> | null;
  manifestCache: IntegrationManifestCache;
}): Promise<ResolutionFieldError[]> {
  const skills = parseManifestSkills(params.agentManifest);
  if (skills.length === 0) return [];

  const integrations = await Promise.all(
    parseManifestIntegrations(params.agentManifest).map((entry) =>
      fetchIntegrationManifest(entry.id, params.manifestCache),
    ),
  );
  if (integrations.some((result) => result.ok && providesWorkspace(result.manifest))) return [];

  const factsOf = skillFactsReader(params);
  const facts = await Promise.all(skills.map(({ id, version }) => factsOf(id, version)));
  return skills
    .filter((_, index) => facts[index]?.shipsScripts)
    .map(({ id }) => ({
      field: `skills.${id}`,
      code: SKILL_SCRIPTS_NEED_SANDBOX,
      message: `Skill '${id}' ships scripts, and no integration the agent declares gives the run a workspace to execute them in (declare @appstrate/sandbox). The run starts; the skill's scripts are unavailable to it.`,
    }));
}

function fillContextWarnings(
  tokens: number,
  declaredWindow: number | null | undefined,
): ResolutionFieldError[] {
  const contextWindow = declaredWindow ?? DEFAULT_CONTEXT_WINDOW;
  if (tokens <= contextWindow * LOADED_SKILLS_SHARE) return [];
  return [
    {
      field: "skills",
      code: SKILLS_FILL_CONTEXT,
      message: `The skills loaded in the agent's system prompt take about ${tokens} tokens, more than a quarter of the context window of the model configured in Appstrate (${contextWindow} tokens). Nothing is cut; to leave the run more room, set on_demand: true in skills_configuration for the skills needed only in some cases.`,
    },
  ];
}

export function bundledSkillsFillContextWarnings(
  bundle: Bundle,
  contextWindow: number | null | undefined,
): ResolutionFieldError[] {
  const { loaded } = skillsFromBundle(bundle);
  return fillContextWarnings(
    loaded.reduce((sum, skill) => sum + estimateTokens(skill.content), 0),
    contextWindow,
  );
}

/**
 * `skills_fill_context` where the platform builds no bundle: a validation, a remote run. Never
 * throws: a remote run is created by then.
 */
export async function declaredSkillsFillContextWarnings(params: {
  agentManifest: Record<string, unknown>;
  orgId: string;
  dependencyOverrides: Record<string, string> | null;
  packageId: string;
  modelIds: readonly string[];
  payerUserId: string | null;
}): Promise<ResolutionFieldError[]> {
  const loaded = parseManifestSkills(params.agentManifest).filter((skill) => !skill.on_demand);
  if (loaded.length === 0) return [];
  const factsOf = skillFactsReader(params);
  const facts = await Promise.all(loaded.map(({ id, version }) => factsOf(id, version)));
  const tokens = facts.reduce((sum, fact) => sum + (fact?.tokens ?? 0), 0);
  try {
    const cascade = await resolveModelCascade(
      params.orgId,
      params.packageId,
      params.modelIds,
      params.payerUserId,
    );
    return fillContextWarnings(tokens, cascade?.model.contextWindow);
  } catch (err) {
    logger.warn("skills context check skipped: model unreadable", { error: getErrorMessage(err) });
    return [];
  }
}
