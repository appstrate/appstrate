// SPDX-License-Identifier: Apache-2.0

/**
 * `prompts/list` and `prompts/get`: one launch prompt per agent the caller can
 * run, in every space of the connection where it may (`start_run`'s own
 * surface). A prompt is user-controlled — clients expose it as a slash command
 * and the model cannot invoke it — so typing the command is what authorizes
 * the metered run.
 *
 * Every read is an in-process dispatch with the caller's credentials into the
 * prompt's space, so the routes' own guards decide. A prompt launches what the
 * dashboard's « Lancer » does: the draft for who may write the agent, else its
 * latest published version. `prompts/list` reads only `GET /api/agents`, once
 * per space ({@link launchable}). `prompts/get` reads that list to resolve the
 * name, then the requested agent's detail for its input contract.
 */

import {
  AGENT_PROMPT_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  type AgentPromptIntegration,
  type AgentPromptMeta,
  type AppstratePromptProvider,
  type GetPromptResult,
  type Prompt,
} from "@appstrate/mcp-transport";
import { encodePackageIdPath, parseScopedName } from "@appstrate/core/naming";
import {
  agentPromptDescription,
  agentPromptName,
  renderAgentPrompt,
  scopeCollisionPromptName,
  spaceCollisionPromptName,
  type AgentLaunchView,
} from "./agent-prompt-render.ts";
import type { Dispatch, McpSurface } from "./tools.ts";
import { dispatchGet, listAgents, readSpaces, type AgentHit } from "./discovery.ts";

/** A space the connection reaches, as the prompts need it. */
export interface PromptSpace {
  id: string;
  name: string;
  surface: Pick<McpSurface, "runs">;
  /** The caller's grants there. */
  permissions: ReadonlySet<string>;
}

export interface AgentPromptContext {
  origin: string;
  authHeaders: Headers;
  /** A dispatch run in one of `spaces`. */
  dispatchIn: (spaceId: string) => Dispatch;
  spaces: readonly PromptSpace[];
  /** Whether the connection's tools take `space_id`: `false` when pinned to one space. */
  namesSpace: boolean;
}

/** A launchable agent of a space, with the prompt name it gets. */
interface NamedAgent {
  packageId: string;
  title: string;
  description: string;
  name: string;
  spaceId: string;
  icon: string | null;
  color: string | null;
  integrations: AgentPromptIntegration[];
}

const REQUEST_ARGUMENT = {
  name: "request",
  description:
    "What to tell the agent, in your own words: its message when it takes one, and what the model " +
    "builds the run's parameters from.",
  required: false,
};

/** `ctx` reading in `spaceId`. */
const readingIn = (ctx: AgentPromptContext, spaceId: string) => ({
  origin: ctx.origin,
  authHeaders: ctx.authHeaders,
  dispatch: ctx.dispatchIn(spaceId),
});

/**
 * Whether the caller has a definition of `agent` to launch in `space`. A credential bound to its
 * spaces (the chat's) acts confined to the one it enters, where a draft is writable in the
 * agent's home only: an agent without a published version is named there alone.
 */
const launchable = (agent: AgentHit, space: PromptSpace): boolean =>
  agent.published || (agent.home_space_id === space.id && space.permissions.has("agents:write"));

/**
 * Names in space order, then package id order, over launchable agents only. The
 * first claimant of `run-<name>` keeps it; the same agent in a later space
 * takes `run-<space>-<name>`, another agent with the same name
 * `run-<scope>-<name>`.
 */
async function nameAgents(ctx: AgentPromptContext): Promise<NamedAgent[]> {
  const { answered } = await readSpaces(
    ctx.spaces.filter((space) => space.surface.runs),
    (space) => listAgents(readingIn(ctx, space.id)),
  );
  const taken = new Set<string>();
  const named: NamedAgent[] = [];
  for (const { space, value } of answered) {
    const agents = value.agents
      .filter((agent) => launchable(agent, space))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const { id, display_name: title, description, icon, color, integrations } of agents) {
      const segment = parseScopedName(id)!.name;
      const preferred = agentPromptName(segment);
      const name = !taken.has(preferred)
        ? preferred
        : named.some((other) => other.packageId === id)
          ? spaceCollisionPromptName(segment, space.name, taken)
          : scopeCollisionPromptName(id, taken);
      taken.add(name);
      named.push({
        packageId: id,
        title,
        description,
        name,
        spaceId: space.id,
        icon,
        color,
        integrations,
      });
    }
  }
  return named;
}

/**
 * The agent's launch contract at the definition the route gives the caller who names none
 * (`defaultDefinitionSelector`), or `null` when the route refuses it (4xx); a 5xx or a failed
 * dispatch throws an `InternalError`.
 */
async function resolveAgent(
  ctx: AgentPromptContext,
  agent: NamedAgent,
): Promise<AgentLaunchView | null> {
  let response: Response;
  try {
    response = await dispatchGet(
      readingIn(ctx, agent.spaceId),
      `/api/packages/agents/${encodePackageIdPath(agent.packageId)}`,
    );
  } catch (err) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Could not read agent "${agent.packageId}".`,
      {
        cause: String(err),
      },
    );
  }
  // A 5xx says nothing about the agent: an internal error the client may retry, never the
  // invalid-params answer that means "not an agent you can launch".
  if (response.status >= 500) {
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Could not read agent "${agent.packageId}" (HTTP ${response.status}).`,
    );
  }
  if (!response.ok) return null;
  const body = (await response.json()) as {
    display_name?: unknown;
    description?: unknown;
    version?: unknown;
    definition?: unknown;
    message?: AgentLaunchView["message"];
    input?: AgentLaunchView["input"];
  };
  const input = body.input;
  const version = body.definition === "draft" ? "draft" : body.version;
  if (typeof version !== "string" || !input || !Array.isArray(input.locked_fields)) {
    return null;
  }
  return {
    packageId: agent.packageId,
    ...(ctx.namesSpace ? { spaceId: agent.spaceId } : {}),
    version,
    title:
      typeof body.display_name === "string" && body.display_name.trim()
        ? body.display_name
        : agent.packageId,
    description: typeof body.description === "string" ? body.description : "",
    message: body.message ?? null,
    input,
  };
}

function toPrompt(agent: NamedAgent): Prompt {
  return {
    name: agent.name,
    title: agent.title,
    description: agentPromptDescription(agent),
    arguments: [REQUEST_ARGUMENT],
    _meta: {
      [AGENT_PROMPT_META_KEY]: {
        packageId: agent.packageId,
        spaceId: agent.spaceId,
        icon: agent.icon,
        color: agent.color,
        integrations: agent.integrations,
      } satisfies AgentPromptMeta,
    },
  };
}

export function buildAgentPromptProvider(ctx: AgentPromptContext): AppstratePromptProvider {
  return {
    list: async () => (await nameAgents(ctx)).map(toPrompt),
    get: async (name, args): Promise<GetPromptResult> => {
      const agent = (await nameAgents(ctx)).find((candidate) => candidate.name === name);
      const view = agent ? await resolveAgent(ctx, agent) : null;
      // One answer for unknown and unlaunchable names: the error never confirms an agent exists.
      if (!view)
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid prompt name: ${name}`);
      return {
        description: agentPromptDescription(view),
        messages: [
          { role: "user", content: { type: "text", text: renderAgentPrompt(view, args.request) } },
        ],
      };
    },
  };
}
