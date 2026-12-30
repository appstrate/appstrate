// SPDX-License-Identifier: Apache-2.0

/**
 * The agents and skills `search` lists and `describe` details, beside the operations of the
 * catalog (`tools.ts`) and the integration tools (`integration-tools.ts`).
 *
 * Agents are read by an in-process dispatch on the routes a REST client reads them from
 * (`GET /api/agents`, `GET /api/packages/agents/{scope}/{name}`), in the space the call entered,
 * so their guards decide. Skills are read through the Skills extension's reader (`skills.ts`),
 * the one `resources/read` and the `read` tool use, so a skill is listed exactly when it can be
 * read.
 */

import { mapWithConcurrency } from "@appstrate/core/map-with-concurrency";
import { encodePackageIdPath, parseScopedName } from "@appstrate/core/naming";
import { parseSkillUri } from "@appstrate/core/skill-address";
import { isModelInvocable } from "@appstrate/core/skill-uri";
import { ApiError } from "../../lib/errors.ts";
import { logger } from "../../lib/logger.ts";
import type { DispatchContext } from "./api-call-batch.ts";
import type { SkillDefinitionSelector } from "../../services/skill-read.ts";
import { noSkillAt, type SkillServer } from "./skills.ts";
import { spaceMismatchRefusal } from "./spaces.ts";
import { asRecord, dispatchHeaders, type Refusal, type RouteRefusal } from "./tool-results.ts";
import { readAgentPromptIntegration, type AgentPromptIntegration } from "@appstrate/mcp-transport";

/** The skills the connection reaches, as the Skills extension serves them. */
export type McpSkillReader = Pick<SkillServer, "list" | "entry" | "read">;

/** Spaces read at once by a search across spaces. */
const SPACES_AT_ONCE = 4;

interface SpaceReads<S, T> {
  answered: { space: S; value: T }[];
  refused: { space: S; refused: RouteRefusal }[];
}

const isRefused = (value: object): value is { refused: RouteRefusal } => "refused" in value;

/**
 * `read` in each of `spaces` (concurrently, bounded), the answers apart from the spaces whose
 * route refused. Without `spaces` (a pinned connection), one read in the space it is in.
 */
export function readSpaces<S, T extends object>(
  spaces: readonly S[],
  read: (space: S) => Promise<T | { refused: RouteRefusal }>,
): Promise<SpaceReads<S, T>>;
export function readSpaces<S, T extends object>(
  spaces: readonly S[] | undefined,
  read: (space: S | undefined) => Promise<T | { refused: RouteRefusal }>,
): Promise<SpaceReads<S | undefined, T>>;
export async function readSpaces<S, T extends object>(
  spaces: readonly S[] | undefined,
  read: (space: S | undefined) => Promise<T | { refused: RouteRefusal }>,
): Promise<SpaceReads<S | undefined, T>> {
  const reads = await mapWithConcurrency(spaces ?? [undefined], SPACES_AT_ONCE, async (space) => ({
    space,
    value: await read(space),
  }));
  const answered: SpaceReads<S | undefined, T>["answered"] = [];
  const refused: SpaceReads<S | undefined, T>["refused"] = [];
  for (const { space, value } of reads) {
    if (isRefused(value)) refused.push({ space, refused: value.refused });
    else answered.push({ space, value });
  }
  return { answered, refused };
}

/** The `unsearched` field of a section: the spaces (none for a pinned connection) whose read was refused. */
export function unsearched(
  refused: readonly { space: { id: string } | undefined; refused: RouteRefusal }[],
): { unsearched?: { space_id: string; status: number; code?: string }[] } {
  const spaces = refused.flatMap(({ space, refused: route }) => {
    if (!space) return [];
    const code = asRecord(route.body)?.code;
    return [
      { space_id: space.id, status: route.status, ...(typeof code === "string" ? { code } : {}) },
    ];
  });
  return spaces.length > 0 ? { unsearched: spaces } : {};
}

/**
 * The `searched` of a section: the spaces named by the `granted_in` of an entry shown. A space
 * that answered nothing shown contributed nothing to the result.
 */
export function spacesShown(...lists: readonly (readonly { granted_in?: readonly string[] }[])[]) {
  return [...new Set(lists.flat().flatMap((entry) => entry.granted_in ?? []))];
}

export interface AgentHit {
  id: string;
  display_name: string;
  description: string;
  published: boolean;
  /** The message it takes, `null` when it takes none. */
  message: Record<string, unknown> | null;
  /** The home space, `null` where the index withholds it. */
  home_space_id: string | null;
  icon: string | null;
  color: string | null;
  /** The index's `integrations`, as the launch prompts draw them. */
  integrations: AgentPromptIntegration[];
}

/** A GET dispatched in-process, in the space `ctx` enters. */
export function dispatchGet(
  ctx: DispatchContext,
  path: string,
  signal?: AbortSignal,
): Promise<Response> {
  return ctx.dispatch(
    new Request(new URL(path, ctx.origin).toString(), {
      method: "GET",
      headers: dispatchHeaders(ctx.authHeaders),
      ...(signal ? { signal } : {}),
    }),
  );
}

/** The agents index of a space (`GET /api/agents`), the one reader of its rows. */
export async function listAgents(
  ctx: DispatchContext,
  signal?: AbortSignal,
): Promise<{ agents: AgentHit[] } | { refused: RouteRefusal }> {
  const response = await dispatchGet(ctx, "/api/agents", signal);
  const body = asRecord(await response.json().catch(() => undefined));
  if (!response.ok || !Array.isArray(body?.data)) {
    return { refused: { status: response.status, body: body ?? null } };
  }
  const agents = body.data.flatMap((raw): AgentHit[] => {
    const row = asRecord(raw);
    const id = row?.id;
    if (typeof id !== "string" || parseScopedName(id) === null) return [];
    const name = typeof row?.display_name === "string" ? row.display_name.trim() : "";
    return [
      {
        id,
        display_name: name || id,
        description: typeof row?.description === "string" ? row.description : "",
        published: row?.published === true,
        message: asRecord(row?.message) ?? null,
        home_space_id: typeof row?.home_space_id === "string" ? row.home_space_id : null,
        icon: typeof row?.icon === "string" ? row.icon : null,
        color: typeof row?.color === "string" ? row.color : null,
        integrations: Array.isArray(row?.integrations)
          ? row.integrations.flatMap((entry) => readAgentPromptIntegration(entry) ?? [])
          : [],
      },
    ];
  });
  return { agents };
}

/** Fields of the agent detail a launch needs; the rest is the agent's editor state. */
const AGENT_LAUNCH_FIELDS = [
  "display_name",
  "description",
  "version",
  "definition",
  "active",
  "home_writable",
  "message",
  "input",
  "output",
  "effective_timeout_seconds",
  "dependencies",
] as const;

/**
 * An agent's launch contract, from its detail at the definition a launch by this caller runs
 * (`GET /api/packages/agents/{scope}/{name}?version=latest`, what a launch with `version` omitted runs): its input schema, stored
 * values and locked fields, its output, and the integrations it declares.
 */
export async function describeAgent(
  ctx: DispatchContext,
  id: string,
  /**
   * How a launch is named: `null` when the caller is not offered `start_run`, else the space
   * it names org-wide (`start_run` requires `space_id` there).
   */
  launch: { spaceId?: string } | null,
): Promise<{ agent: Record<string, unknown> } | { refused: RouteRefusal } | { refusal: Refusal }> {
  const scoped = parseScopedName(id);
  if (!scoped) {
    return {
      refusal: {
        code: "invalid_argument",
        error: `Not an agent id: ${id}. An agent is named \`@scope/name\`, as search returns it.`,
        arguments: ["id"],
      },
    };
  }
  const response = await dispatchGet(
    ctx,
    `/api/packages/agents/${encodePackageIdPath(id)}?version=latest`,
  );
  const body = asRecord(await response.json().catch(() => undefined));
  if (!response.ok || !body) {
    return { refused: { status: response.status, body: body ?? null } };
  }
  const agent: Record<string, unknown> = { id };
  for (const field of AGENT_LAUNCH_FIELDS) {
    if (body[field] !== undefined) agent[field] = body[field];
  }
  // An agent not active in the space cannot be launched there.
  if (launch && body.active !== false)
    agent.run_with = {
      tool: "start_run",
      arguments: {
        kind: "agent",
        scope: `@${scoped.scope}`,
        name: scoped.name,
        ...(launch.spaceId ? { space_id: launch.spaceId } : {}),
      },
    };
  return { agent };
}

export interface SkillHit {
  id: string;
  packageId: string;
  name: string;
  description: string;
  /** The space of its URI: where it is read. */
  granted_in: [string];
}

/**
 * The skills of one space the model may pick, as `skills/list` lists them, each package once: its
 * published version, or with `draft`, its draft where the caller may read one. Of the two lists a
 * drafts search reads, one that fails is left out, as from the chat's catalogue; the refusal of the
 * space when none can be read (an archive unavailable).
 */
export async function listSkills(
  reader: McpSkillReader,
  spaceId: string,
  definition: SkillDefinitionSelector,
  requestId: string,
): Promise<{ skills: SkillHit[] } | { refused: RouteRefusal }> {
  const definitions = definition === "draft" ? (["published", "draft"] as const) : [definition];
  const lists = await Promise.allSettled(definitions.map((each) => reader.list(each, [spaceId])));
  const failures = lists.flatMap((list) => (list.status === "rejected" ? [list.reason] : []));
  if (failures.length === lists.length) {
    const [err] = failures;
    if (!(err instanceof ApiError)) throw err;
    return { refused: { status: err.status, body: err.toProblemDetail(requestId) } };
  }
  for (const err of failures) {
    logger.warn("skill list failed — its skills left out of the search", {
      requestId,
      spaceId,
      err: String(err),
    });
  }
  const entries = lists.flatMap((list) => (list.status === "fulfilled" ? list.value : []));
  // A draft, listed after, takes the place of its package's published version.
  const byPackage = new Map<string, SkillHit | null>();
  for (const entry of entries) {
    const address = parseSkillUri(entry.uri);
    if (!address) continue;
    byPackage.set(
      address.packageId,
      // A search is the model picking by itself, and its results carry no front matter to judge.
      isModelInvocable(entry.frontmatter)
        ? {
            id: entry.uri,
            packageId: address.packageId,
            name: entry.frontmatter.name,
            description: entry.frontmatter.description,
            granted_in: [address.spaceId],
          }
        : null,
    );
  }
  return { skills: [...byPackage.values()].filter((hit) => hit !== null) };
}

/** The refusal of a skill URI in another space than the one the call entered, or `undefined`. */
export function skillSpaceRefusal(
  uri: string,
  spaceId: string,
  argument: string,
): Refusal | undefined {
  const address = parseSkillUri(uri);
  return address && address.spaceId !== spaceId
    ? spaceMismatchRefusal(`space ${spaceId}`, argument)
    : undefined;
}

/** A skill's entry: its frontmatter and the `skill://` URI of each of its files. */
export async function describeSkill(
  reader: McpSkillReader,
  uri: string,
  spaceId: string,
): Promise<{ skill: Record<string, unknown> } | { refusal: Refusal }> {
  const mismatch = skillSpaceRefusal(uri, spaceId, "id");
  if (mismatch) return { refusal: mismatch };
  const address = parseSkillUri(uri);
  const entry = address ? await reader.entry(uri) : null;
  if (!address || !entry) {
    return {
      refusal: {
        code: "not_found",
        error: noSkillAt(uri, true),
        arguments: ["id"],
      },
    };
  }
  return {
    skill: {
      id: entry.uri,
      packageId: address.packageId,
      frontmatter: entry.frontmatter,
      resources: entry.resources,
    },
  };
}
