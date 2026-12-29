// SPDX-License-Identifier: Apache-2.0

/**
 * The `integration_tool` kind of `search` and `describe` for a run or a conversation. Such an agent
 * uses an integration only through its own list, as tools of its own, so what it finds here is the
 * integrations its person could put on that list, as facts, and nothing to call.
 */

import type { PresentationSubject } from "@appstrate/core/mcp-presentation";
import {
  whyNoTool,
  type AddableIntegration,
  type AddableIntegrations,
} from "../../services/addable-integrations.ts";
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

/** What `search` says of the kind, for its description: the one place that says how to get one. */
export const OWN_INTEGRATIONS_DESCRIPTION =
  " You act through an integration only with the tools you hold of it, those of your own list. " +
  "`integration_tools` lists the integrations your person could give you: `on_list` (on your " +
  "list), `active` (switched on in their personal space), `account` (`connected`, " +
  "`needs_reconnection`, `none` or `not_needed`), `accounts` (one whose `state` is `to_replace` " +
  "cannot be reconnected), `space_id` (where an account of it is connected), `tools` as far as " +
  "known, `pending_approval` (how many tools wait for approval), `why_no_tool` (why it has no " +
  "tool to propose yet) and `replaced_by` (the integration recommended in its place: propose " +
  "that one instead, unless the person wants this one or that one cannot do what is needed; one " +
  "already on your list keeps working). To get one, or to put back one of your list that gives " +
  "you no tool:\n" +
  "1. When `account` is `none` or `needs_reconnection`, an account comes first: offer " +
  "`initiateIntegrationConnect` with that `space_id`, and with the `connection_id` of the account " +
  "to reconnect; leave it out to connect another in place of one `to_replace`. Without a " +
  "`space_id`, the person connects it on the integration's page. Stop until it is done, then " +
  "search again.\n" +
  "2. Then call `propose_settings`, with the `connection_id` of the account to use when there are " +
  "several: ask the person which when they did not say. With no known tool and no `why_no_tool`, " +
  "propose it anyway: the answer names its tools. While `why_no_tool` stays, tell the person why " +
  "instead.\n" +
  "Without `propose_settings`, say what you need and what for: the person changes your list on " +
  "your page, **My assistant** for an assistant, the agent's page otherwise. The `space_id` " +
  "argument does not apply to this kind.";

/** What `describe` says of the kind, for its description. */
export const OWN_INTEGRATION_DESCRIBED =
  " An `integration_tool`: the integration of that `id` as `search` gives it, each of its known " +
  "tools described.";

function item(integration: AddableIntegration, ofAssistant: boolean) {
  const { description, accounts, connectIn, pendingTools } = integration;
  const why = integration.tools.length === 0 ? whyNoTool(integration) : null;
  return {
    id: integration.integration_package_id,
    display_name: integration.display_name,
    ...(description ? { description: excerpt(description) } : {}),
    ...(integration.replacedBy ? { replaced_by: integration.replacedBy } : {}),
    on_list: integration.onList,
    active: integration.active,
    account: integration.account,
    // Another agent's run is read by others than the person, whose accounts and space these are.
    ...(ofAssistant && accounts.length > 0 ? { accounts } : {}),
    ...(ofAssistant && connectIn ? { space_id: connectIn } : {}),
    ...(pendingTools > 0 ? { pending_approval: pendingTools } : {}),
    ...(why ? { why_no_tool: why } : {}),
  };
}

/** The section of a search, ranked by `tokens`; an integration's tools the query names come first. */
export function searchOwnIntegrations(
  { integrations, ofAssistant }: AddableIntegrations,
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
          ...item(integration, ofAssistant),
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
  { integrations, ofAssistant }: AddableIntegrations,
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
      ...item(integration, ofAssistant),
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
