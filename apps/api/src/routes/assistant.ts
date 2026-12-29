// SPDX-License-Identifier: Apache-2.0

/**
 * **My assistant**: the caller's personal assistant, its memory and the changes it proposes. The
 * assistant is always found from the session: no request names one. Whoever may write in the chat
 * may do all of it; an integration or a schedule in a proposal follows their role.
 */

import { Hono, type Context, type Next } from "hono";
import { z } from "zod";
import { MAX_INSTRUCTIONS, MAX_SKILLS } from "@appstrate/core/assistant-limits";
import { chatActsIn } from "@appstrate/core/chat-contract";
import { modelGenerationSettingsSchema } from "@appstrate/core/model-generation";
import { readJsonBody } from "@appstrate/core/request-body";
import { db } from "@appstrate/db/client";
import type { AppEnv } from "../types/index.ts";
import { assertIfMatch, setEtag } from "../lib/conditional-request.ts";
import { invalidRequest, notFound } from "../lib/errors.ts";
import { callerReachableSpaces } from "../lib/reachable-spaces.ts";
import { requireOrgPathMembership } from "../middleware/org-path-context.ts";
import { rateLimit } from "../middleware/rate-limit.ts";
import { requireDashboardSession } from "../middleware/require-dashboard-session.ts";
import { permissionDenied } from "../middleware/require-permission.ts";
import { enterSpaceById } from "../middleware/space-context.ts";
import { findAssistant, openAssistant, type Assistant } from "../services/assistant/assistant.ts";
import { agentWriter, assertOwnDashboard } from "../services/assistant/lock.ts";
import {
  clearAssistantMemories,
  correctAssistantMemory,
  deleteAssistantMemory,
  listAssistantMemories,
} from "../services/assistant/memories.ts";
import {
  acceptProposal,
  getProposal,
  refuseProposal,
  type ProposalWire,
} from "../services/assistant/proposals.ts";
import {
  assistantVersion,
  assistantWire,
  fitModel,
  judgeAssistantWrite,
  readAssistantState,
  recordAssistantWrite,
  withSkills,
  writeAssistant,
} from "../services/assistant/settings.ts";
import { recordAuditFromContext } from "../services/audit.ts";
import { wakeConversation } from "../services/chat-messages/wake.ts";

export const patchAssistantSchema = z
  .strictObject({
    instructions: z.string().max(MAX_INSTRUCTIONS).optional(),
    skills: z.array(z.string()).max(MAX_SKILLS).optional(),
    model_id: z.string().min(1).nullable().optional(),
    generation: modelGenerationSettingsSchema.nullable().optional(),
    memory_enabled: z.boolean().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "Name at least one setting to change",
  });

/** The slot or note's text; the service bounds a note as its tool does. */
export const patchAssistantMemorySchema = z.strictObject({
  content: z.string().trim().min(1).max(MAX_INSTRUCTIONS),
});

/** The caller themselves at the dashboard, who may write in the chat of a space they reach. */
async function requireOwnChat(c: Context<AppEnv>, next: Next) {
  assertOwnDashboard(c);
  const spaces = await callerReachableSpaces(c, c.get("orgId"));
  if (!spaces.some(({ permissions }) => chatActsIn([...permissions]))) {
    throw permissionDenied(c, "chat:write");
  }
  return next();
}

const owner = (c: Context<AppEnv>) => ({ orgId: c.get("orgId"), userId: c.get("user").id });

/**
 * The card as answered, its conversation going on. Once the answer is committed: a message being
 * written ends after that, and then finds the card itself.
 */
function answered(c: Context<AppEnv>, proposal: ProposalWire) {
  void wakeConversation({ orgId: c.get("orgId"), sessionId: proposal.chat_session_id });
  return c.json(proposal);
}

/** Acts in the personal space the assistant lives in: its permissions are those of what follows. */
async function enter(c: Context<AppEnv>, assistant: Assistant): Promise<void> {
  const { spaceId, orgId } = assistant.scope;
  await enterSpaceById(c, spaceId, orgId);
  c.set("spaceId", spaceId);
}

async function requireAssistant(c: Context<AppEnv>): Promise<Assistant> {
  const { orgId, userId } = owner(c);
  const assistant = await findAssistant(orgId, userId);
  if (!assistant) throw notFound("You have no assistant yet");
  await enter(c, assistant);
  return assistant;
}

/** What is stored now, and its version for the next write. */
async function assistantSheet(c: Context<AppEnv>, assistant: Assistant) {
  const state = await readAssistantState(assistant);
  setEtag(c, assistantVersion(state));
  return assistantWire(c, assistant, state);
}

function memoryId(c: Context<AppEnv>): number {
  const id = z.coerce.number().pipe(z.int32().min(1)).safeParse(c.req.param("id"));
  if (!id.success) throw invalidRequest("Invalid memory id", "id");
  return id.data;
}

export function createAssistantRouter() {
  const router = new Hono<AppEnv>();
  const own = [requireOrgPathMembership, requireDashboardSession, requireOwnChat] as const;

  router.get("/:orgId/assistant", ...own, async (c) =>
    c.json(await assistantSheet(c, await requireAssistant(c))),
  );

  // Opening My assistant: finds it, or creates it as the first message does.
  router.post("/:orgId/assistant", ...own, rateLimit(60), async (c) => {
    const { orgId, userId } = owner(c);
    const opened = await openAssistant(orgId, userId);
    if (!opened) throw notFound("You have no assistant in this organization");
    await enter(c, opened.assistant);
    return c.json(await assistantSheet(c, opened.assistant), opened.created ? 201 : 200);
  });

  router.patch("/:orgId/assistant", ...own, rateLimit(60), async (c) => {
    const assistant = await requireAssistant(c);
    const body = await readJsonBody(c, patchAssistantSchema);
    const state = await readAssistantState(assistant);
    assertIfMatch(c, assistantVersion(state), { required: true });
    const { model_id: modelId, skills } = body;
    const { generation } = await fitModel(
      assistant,
      { modelId, generation: body.generation },
      "generation",
    );
    const write = await judgeAssistantWrite(c, state, {
      instructions: body.instructions,
      modelId,
      generation,
      memoryEnabled: body.memory_enabled,
      ...(skills ? { manifest: await withSkills(assistant, state.manifest, skills) } : {}),
    });
    await db.transaction((tx) => writeAssistant(tx, agentWriter(c), assistant, state, write));
    await recordAssistantWrite(c, assistant, state, write);
    return c.json(await assistantSheet(c, assistant));
  });

  router.get("/:orgId/assistant/memories", ...own, async (c) =>
    c.json(await listAssistantMemories(await requireAssistant(c))),
  );

  router.patch("/:orgId/assistant/memories/:id", ...own, rateLimit(60), async (c) => {
    const assistant = await requireAssistant(c);
    const id = memoryId(c);
    const { content } = await readJsonBody(c, patchAssistantMemorySchema);
    const memory = await correctAssistantMemory(agentWriter(c), assistant, id, content);
    await recordMemoryWrite(c, assistant, "agent.memory_updated", { memoryId: id });
    return c.json(memory);
  });

  router.delete("/:orgId/assistant/memories/:id", ...own, rateLimit(60), async (c) => {
    const assistant = await requireAssistant(c);
    const id = memoryId(c);
    await deleteAssistantMemory(agentWriter(c), assistant, id);
    await recordMemoryWrite(c, assistant, "agent.memory_deleted", { memoryId: id });
    return c.body(null, 204);
  });

  router.delete("/:orgId/assistant/memories", ...own, rateLimit(60), async (c) => {
    const assistant = await requireAssistant(c);
    const memoriesDeleted = await clearAssistantMemories(agentWriter(c), assistant);
    await recordMemoryWrite(c, assistant, "agent.persistence_bulk_deleted", { memoriesDeleted });
    return c.body(null, 204);
  });

  // Served without an assistant: the card stays in its conversation when the assistant is deleted.
  router.get("/:orgId/assistant/proposals/:id", ...own, async (c) =>
    c.json(await getProposal(owner(c), c.req.param("id"))),
  );

  router.post("/:orgId/assistant/proposals/:id/accept", ...own, rateLimit(60), async (c) => {
    const { orgId, userId } = owner(c);
    const assistant = await findAssistant(orgId, userId);
    if (assistant) await enter(c, assistant);
    return answered(c, await acceptProposal(c, owner(c), c.req.param("id")));
  });

  router.post("/:orgId/assistant/proposals/:id/refuse", ...own, rateLimit(60), async (c) =>
    answered(c, await refuseProposal(owner(c), c.req.param("id"))),
  );

  return router;
}

/** The events the memory routes of any agent record: which memory, never what it said. */
const recordMemoryWrite = (
  c: Context<AppEnv>,
  { packageId }: Assistant,
  action: string,
  after: { memoryId: number } | { memoriesDeleted: number },
) => recordAuditFromContext(c, { action, resourceType: "agent", resourceId: packageId, after });
