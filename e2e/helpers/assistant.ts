// SPDX-License-Identifier: Apache-2.0

/**
 * The reader's personal assistant, answered here: its memories come from a model's calls and its
 * proposals from its own tool, and neither runs in a browser spec. What the page writes is kept, so
 * the next read shows it.
 */

import type { Page } from "@playwright/test";
import type { components } from "../../apps/web/src/api/schema.d.ts";

type Schemas = components["schemas"];

const NOT_FOUND = {
  status: 404,
  contentType: "application/problem+json",
  json: { type: "about:blank", title: "Not Found", status: 404, code: "not_found" },
};

const AT = "2026-12-20T08:00:00.000Z";

export const memoryRow = (
  id: number,
  content: string,
  over: Partial<Schemas["AssistantMemory"]> = {},
): Schemas["AssistantMemory"] => ({
  object: "assistant_memory",
  id,
  key: null,
  content,
  createdAt: AT,
  updatedAt: AT,
  runId: null,
  scheduleId: null,
  chat_session_id: null,
  ...over,
});

export async function stubAssistant(
  page: Page,
  orgId: string,
  spaceId: string,
  start: { memories?: Schemas["AssistantMemory"][]; proposal?: Schemas["AssistantProposal"] } = {},
) {
  let { memories = [], proposal } = start;
  const created: Schemas["Assistant"] = {
    object: "assistant",
    id: "@acme/assistant",
    spaceId,
    instructions: "Sois bref.",
    skills: [],
    model_id: null,
    generation: null,
    memory_enabled: true,
  };
  let assistant: Schemas["Assistant"] | null = created;
  /** Every write, as `METHOD path body`, the path taken from the assistant's own. */
  const writes: string[] = [];
  const root = `/api/orgs/${orgId}/assistant`;
  await page.route(`**${root}{,/**}`, async (route) => {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname.slice(root.length);
    const body = request.postDataJSON() as Record<string, unknown> | null;
    if (method !== "GET")
      writes.push([method, path, body && JSON.stringify(body)].join(" ").trim());
    const [, part, id, answer] = path.split("/");
    if (!part) {
      if (method === "POST") assistant ??= created;
      if (method === "PATCH") assistant = { ...(assistant ?? created), ...body };
      return assistant ? route.fulfill({ json: assistant }) : route.fulfill(NOT_FOUND);
    }
    if (part === "proposals" && proposal) {
      if (answer) proposal = { ...proposal, status: answer === "accept" ? "applied" : "refused" };
      return route.fulfill({ json: proposal });
    }
    if (method === "PATCH" && !memories.some((held) => held.id === Number(id)))
      return route.fulfill(NOT_FOUND);
    if (method === "PATCH") {
      memories = memories.map((held) =>
        held.id === Number(id) ? memoryRow(held.id, String(body?.content)) : held,
      );
      return route.fulfill({ json: memories.find((held) => held.id === Number(id)) });
    }
    if (method === "DELETE") {
      memories = id ? memories.filter((held) => held.id !== Number(id)) : [];
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({
      json: { object: "list", data: memories, hasMore: false, full: false },
    });
  });
  // What the page reads of its agent: no integration on its list.
  const agent = {
    id: created.id,
    home_writable: true,
    dependencies: { integrations: [] },
    input: {
      schema: {},
      values: {},
      locked_fields: [],
      in_force: { values: {}, sources: {} },
      organization: { values: {} },
    },
  } satisfies Partial<Schemas["AgentDetail"]>;
  await page.route(`**/api/packages/agents/${created.id}`, async (route) => {
    const method = route.request().method();
    if (method === "GET") return route.fulfill({ json: agent });
    if (method !== "DELETE") return route.fallback();
    writes.push("DELETE agent");
    assistant = null;
    return route.fulfill({ status: 204 });
  });
  return {
    writes,
    /** Another tab deletes the memory `id`. */
    forgetElsewhere: (id: number) => {
      memories = memories.filter((held) => held.id !== id);
    },
  };
}
