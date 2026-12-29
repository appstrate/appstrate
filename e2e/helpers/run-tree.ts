// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";
import type { paths } from "../../apps/web/src/api/schema.d.ts";

/** Wire shape of a run row (the list item of `GET /api/runs`). */
type RunRow =
  paths["/api/runs"]["get"]["responses"][200]["content"]["application/json"]["data"][number];

/** What a run's own read adds to it. */
type RunDetail = Pick<
  paths["/api/runs/{id}"]["get"]["responses"][200]["content"]["application/json"],
  "can_reply" | "can_message"
>;

type RunsSummary =
  paths["/api/orgs/{orgId}/runs/summary"]["get"]["responses"][200]["content"]["application/json"];

const row = (id: string, over: Partial<RunRow>): RunRow => ({
  id,
  packageId: `@acme/${id}`,
  package_ephemeral: false,
  runNumber: 1,
  runOrigin: "platform",
  status: "success",
  started_at: "2026-10-16T10:00:00.000Z",
  completed_at: "2026-10-16T10:01:00.000Z",
  duration: 60_000,
  cost: 0.01,
  cost_pricing_status: "priced",
  tool_call_count: 2,
  client_tools: null,
  origin_run_id: null,
  root_run_id: null,
  previous_response_id: null,
  conversation_id: null,
  message_session_id: null,
  origin_run: null,
  previous_run: null,
  answered: false,
  answered_by_run_id: null,
  sub_runs: null,
  conversation: null,
  unread: false,
  user_name: "Camille R.",
  file_counts: { input: 0, output: 0 },
  ...over,
});

const summary = (total: number, failed: number, cost: number): RunRow["sub_runs"] => ({
  total,
  active: 0,
  failed,
  cost,
  cost_pricing_status: "priced",
  tool_call_count: total * 2,
});

/**
 * The runs of one conversation, `messages` told oldest first, a minute apart: newest first, as the
 * API lists them, to push on the runs of `stubRunTree`. `previous_response_id` is the message before
 * unless told; a null one, past the first, continued a run that was deleted.
 */
export function conversationRuns(
  shared: Partial<RunRow> & { spaceId: string },
  messages: (Partial<RunRow> & { id: string })[],
) {
  const rows = messages.map((message, index) => ({
    ...row(message.id, {
      started_at: new Date(Date.UTC(2026, 9, 16, 11, index)).toISOString(),
      conversation_id: index === 0 ? null : messages[0]!.id,
      previous_response_id: messages[index - 1]?.id ?? null,
      ...shared,
      ...message,
    }),
    spaceId: shared.spaceId,
  }));
  const conversation = {
    id: null,
    title: null,
    total: rows.length,
    active: rows.filter(({ status }) => status === "running").length,
    failed: rows.filter(({ status }) => status === "failed").length,
    unread: false,
    cost: rows.reduce((sum, { cost }) => sum + cost!, 0),
    cost_pricing_status: "priced" as const,
  };
  return rows.map((run) => ({ ...run, conversation })).reverse();
}

const conversationKey = (run: RunRow) => run.conversation_id ?? run.id;

/**
 * Two roots, « Veille concurrentielle #42 » over « Rapport comparatif #16 » (itself over the inline
 * « Fiche fournisseur ») and « Recherche web #119 », which failed, then « Brouillon de réponse
 * #64 », which failed with nothing below it. A tree this shape needs a model that launches runs:
 * the run lists and their sum are answered here instead, by the filters they are asked with, and
 * each run's own read. Every conversation reads the two roots as the ones it launched. `lead` changes
 * the first; a run pushed on `runs` is answered too.
 */
export async function stubRunTree(
  page: Page,
  spaceId: string,
  lead: Partial<RunRow & RunDetail> = {},
) {
  const under = (origin: { id: string; runNumber: number; agent_name: string }) =>
    ({
      origin_run_id: origin.id,
      root_run_id: "veille",
      origin_run: {
        ...origin,
        status: "success",
        spaceId,
        packageId: `@acme/${origin.id}`,
        package_ephemeral: false,
      },
    }) satisfies Partial<RunRow>;
  const veille = { id: "veille", runNumber: 42, agent_name: "Veille concurrentielle" };
  const rapport = { id: "rapport", runNumber: 16, agent_name: "Rapport comparatif" };
  const runs = [
    row("veille", { ...veille, sub_runs: summary(3, 1, 0.21), ...lead }),
    row("rapport", {
      ...rapport,
      ...under(veille),
      started_at: "2026-10-16T10:00:10.000Z",
      sub_runs: summary(1, 0, 0.08),
    }),
    row("fiche", {
      ...under(rapport),
      agent_name: "Fiche fournisseur",
      package_ephemeral: true,
      started_at: "2026-10-16T10:00:20.000Z",
    }),
    row("recherche", {
      ...under(veille),
      agent_name: "Recherche web",
      runNumber: 119,
      status: "failed",
      started_at: "2026-10-16T10:00:30.000Z",
    }),
    row("brouillon", { agent_name: "Brouillon de réponse", runNumber: 64, status: "failed" }),
  ].map((run) => ({ ...run, spaceId }));

  const treeReads: string[] = [];
  /** The runs a list or its sum is asked for. */
  const asked = (url: string) => {
    const query = new URL(url).searchParams;
    const root = query.get("root_run_id");
    const previous = query.get("previous_response_id");
    const level = query.get("chat_session_id") ? "root" : query.get("level");
    const statuses = query.getAll("status").flatMap((value) => value.split(","));
    const search = query.get("q")?.toLowerCase() ?? "";
    const conversation = query.get("conversation_id");
    const inConversation = query.get("in_conversation");
    const kept = runs.filter(
      (run) =>
        (!root || run.root_run_id === root) &&
        (!previous || run.previous_response_id === previous) &&
        (!conversation || conversationKey(run) === conversation) &&
        (!inConversation || (inConversation === "true") === (run.conversation !== null)) &&
        (!level || (level === "root") === (run.root_run_id === null)) &&
        (statuses.length === 0 || statuses.includes(run.status!)) &&
        run.agent_name!.toLowerCase().includes(search),
    );
    if (query.get("fold") !== "conversation") return kept;
    const isLatest = (run: RunRow) =>
      !kept.some(
        (other) =>
          conversationKey(other) === conversationKey(run) && other.started_at! > run.started_at!,
      );
    return kept.filter(isLatest);
  };
  await page.route(/\/api\/(?:orgs\/[^/]+\/)?runs(?:\?|$)/, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const root = query.get("root_run_id");
    if (root) treeReads.push(root);
    const fields = query.get("fields")?.split(",");
    const data = asked(route.request().url()).map((run) =>
      fields
        ? Object.fromEntries(
            Object.entries(run).filter(([field]) => field === "id" || fields.includes(field)),
          )
        : run,
    );
    await route.fulfill({
      json: { object: "list", data, total: data.length, hasMore: false },
    });
  });
  await page.route(/\/api\/orgs\/[^/]+\/runs\/summary/, async (route) => {
    const kept = asked(route.request().url());
    await route.fulfill({
      json: {
        object: "runs_summary",
        total: kept.length,
        active: kept.filter((run) => run.status === "running").length,
        failed: kept.filter((run) => run.status === "failed").length,
        cost: kept.reduce((sum, run) => sum + run.cost!, 0),
        cost_pricing_status: "priced",
        tool_call_count: kept.reduce((sum, run) => sum + run.tool_call_count!, 0),
      } satisfies RunsSummary,
    });
  });
  await page.route(/\/api\/(?:orgs\/[^/]+\/)?runs\/[a-z]+$/, async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    const run = runs.find((candidate) => candidate.id === id);
    await (run ? route.fulfill({ json: run }) : route.fallback());
  });
  await page.route(/\/api\/(?:orgs\/[^/]+\/)?runs\/[a-z]+\/read$/, (route) =>
    route.fulfill({ status: 204 }),
  );
  return { treeReads, runs };
}
