// SPDX-License-Identifier: Apache-2.0

/**
 * The `integration_tool` kind of `search` and `describe` for a run or a conversation. Such an agent
 * uses an integration only through its own list, as tools of its own, so what it finds here is the
 * integrations its person could put on that list, each with how to add it, and nothing to call.
 */

import type { PresentationSubject } from "@appstrate/core/mcp-presentation";
import {
  beyondProposal,
  howToAdd,
  howToServe,
  lacksAccount,
  TELL_TO_APPROVE,
  type AddableIntegration,
  type AddableIntegrations,
} from "../../services/addable-integrations.ts";
import { NONE_HELD } from "../../services/chat-messages/left-out.ts";
import { integrationSubject } from "../../services/tool-presentation.ts";
import { rankByKeywords } from "./search.ts";
import type { Refusal } from "./tool-results.ts";

/** Tools of one integration a search names, and a describe details; `tool_count` gives the total. */
const MAX_NAMED_TOOLS = 20;
const MAX_DESCRIBED_TOOLS = 100;

/** Characters kept of a text its publisher wrote: enough to choose by. */
const MAX_DESCRIPTION_CHARS = 300;

const excerpt = (text: string) =>
  text.length > MAX_DESCRIPTION_CHARS
    ? `${text.slice(0, MAX_DESCRIPTION_CHARS).toWellFormed()}…`
    : text;

/** What `search` says of the kind, for its description. */
export const OWN_INTEGRATIONS_DESCRIPTION =
  " You act through an integration only with the tools you hold of it, those of your own list. " +
  "`integration_tools` lists the integrations your person could give you, one item each: " +
  "`display_name`, the names of its `tools` as far as they are known, `on_list` (already on your " +
  "list), `active` (switched on in their personal space), `account` (`connected`, " +
  "`needs_reconnection`, `none`, or `not_needed`), `accounts` when several could serve it, with " +
  "`needs_reconnection` on one that no longer signs in, and `next_step`, which says how to get " +
  "it. `space_id` does not apply to it.";

/** What `describe` says of the kind, for its description. */
export const OWN_INTEGRATION_DESCRIBED =
  " An `integration_tool`: the integration of that `id`, each of its known tools described, " +
  "whether it is on your list and, if not, how it is added.";

/** What the agent does about an integration, in one line. */
function nextStep(
  integration: AddableIntegration,
  { assistant, takesIntegrations }: Omit<AddableIntegrations, "integrations">,
): string {
  if (assistant && !takesIntegrations) return NONE_HELD.no_agents_run;
  const { onList, held, active, account } = integration;
  const lacks = lacksAccount(integration);
  if (onList) {
    // The switch and the account are the personal space's: another agent may run elsewhere.
    if (held && (!assistant || (active && !lacks))) {
      return "It is on your list: call its tools, which are tools of yours, unless you were told that it did not start.";
    }
    if (!assistant) {
      return "It is on your list: act with the tools you hold of it. If you hold none, say in your answer that you need it and what for.";
    }
    const missing = [
      ...(active ? [] : ["switched off in the personal space"]),
      ...(lacks
        ? [
            account === "none"
              ? "with no account to serve it"
              : "with no account that still signs in",
          ]
        : []),
    ];
    if (missing.length === 0) {
      if (beyondProposal(integration) === "to_approve") {
        return `It is on your list, but you hold no tool of it: ${TELL_TO_APPROVE}.`;
      }
      return "It is on your list, but you hold no tool of it in this message. Why, and what puts it back, is what you were told of it; if you were told nothing, it was added since, and the next message has it.";
    }
    return `It is on your list, ${missing.join(" and ")}: ${howToServe(integration, assistant)}.`;
  }
  if (!assistant) {
    return "Say in your answer that you need it and what for: the person adds it to your list.";
  }
  return howToAdd(integration, assistant);
}

function item(integration: AddableIntegration, means: Omit<AddableIntegrations, "integrations">) {
  const {
    integration_package_id: id,
    display_name,
    description,
    onList,
    active,
    account,
    accounts,
    pendingTools,
  } = integration;
  return {
    id,
    display_name,
    ...(description ? { description: excerpt(description) } : {}),
    on_list: onList,
    active,
    account,
    // Another agent's run is read by others than the person, whose accounts these are.
    ...(means.assistant && accounts.length > 1
      ? {
          accounts: accounts.map(({ id, label, needsReconnection }) => ({
            id,
            label,
            ...(needsReconnection ? { needs_reconnection: true } : {}),
          })),
        }
      : {}),
    ...(pendingTools > 0 ? { pending_approval: pendingTools } : {}),
    next_step: nextStep(integration, means),
  };
}

/** The section of a search, ranked by `tokens`; an integration's tools the query names come first. */
export function searchOwnIntegrations(
  { integrations, ...means }: AddableIntegrations,
  { tokens, limit }: { tokens: readonly string[]; limit: number },
): { section: Record<string, unknown>; subjects: PresentationSubject[] } {
  const matches = rankByKeywords(integrations, tokens, (integration) => ({
    name: integration.display_name,
    text: [
      integration.integration_package_id,
      integration.description,
      ...integration.tools.flatMap((tool) => [tool.name, tool.description ?? ""]),
    ].join(" "),
  }));
  const shown = matches.slice(0, limit).map((match) => match.item);
  return {
    section: {
      total: matches.length,
      items: shown.map((integration) => {
        const named = rankByKeywords(integration.tools, tokens, (tool) => ({
          name: tool.name,
          text: tool.description ?? "",
        })).map((match) => match.item.name);
        const names = new Set([...named, ...integration.tools.map((tool) => tool.name)]);
        return {
          ...item(integration, means),
          tools: [...names].slice(0, MAX_NAMED_TOOLS),
          ...(names.size > MAX_NAMED_TOOLS ? { tool_count: names.size } : {}),
        };
      }),
    },
    subjects: shown.map((integration) =>
      integrationSubject(integration.integration_package_id, integration),
    ),
  };
}

/** One integration in full, or the refusal of an id a search does not list. */
export function describeOwnIntegration(
  { integrations, ...means }: AddableIntegrations,
  id: string,
): { described: Record<string, unknown> } | { refusal: Refusal } {
  const integration = integrations.find((candidate) => candidate.integration_package_id === id);
  if (!integration) {
    return {
      refusal: {
        code: "not_found",
        error: `No integration '${id}' that your person could give you. Find one with search: its id is a package id, \`@scope/name\`.`,
        arguments: ["id"],
      },
    };
  }
  return {
    described: {
      kind: "integration_tool",
      ...item(integration, means),
      tools: integration.tools.slice(0, MAX_DESCRIBED_TOOLS).map(({ name, description }) => ({
        name,
        ...(description ? { description: excerpt(description) } : {}),
      })),
      ...(integration.tools.length > MAX_DESCRIBED_TOOLS
        ? { tool_count: integration.tools.length }
        : {}),
    },
  };
}
