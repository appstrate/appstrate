// SPDX-License-Identifier: Apache-2.0

/**
 * The `integration_tool` kind of `search` and `describe` for a run or a conversation. Such an agent
 * uses an integration only through its own list, as tools of its own, so what it finds here is the
 * integrations its person could put on that list, each with how to add it, and nothing to call.
 */

import type { PresentationSubject } from "@appstrate/core/mcp-presentation";
import type {
  AddableIntegration,
  AddableIntegrations,
} from "../../services/addable-integrations.ts";
import { integrationSubject } from "../../services/tool-presentation.ts";
import { rankByKeywords } from "./search.ts";
import type { Refusal } from "./tool-results.ts";

/** The tool of `@appstrate/platform` by which a personal assistant proposes a change of itself. */
const PROPOSE_TOOL = "propose_settings";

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
  "list), `active` (switched on in their personal space), `account` (`connected`, `none`, or " +
  "`not_needed`) and `next_step`, which says how to get it. `space_id` changes nothing to it.";

/** What `describe` says of the kind, for its description. */
export const OWN_INTEGRATION_DESCRIBED =
  " An `integration_tool`: the integration of that `id`, each of its known tools described, " +
  "whether it is on your list and, if not, how it is added.";

/** What the agent does about an integration, in one line. */
function nextStep(integration: AddableIntegration, ofAssistant: boolean): string {
  const { onList, account, source, tools, pendingTools } = integration;
  if (onList) {
    if (account !== "none") return "It is on your list: call its tools, which are tools of yours.";
    return ofAssistant
      ? "It is on your list, with no account to serve it: offer to connect one (`initiateIntegrationConnect`)."
      : "It is on your list, with no account to serve it: say in your answer that one must be connected.";
  }
  if (!ofAssistant) {
    return "Say in your answer that you need it and what for: the person adds it to your list.";
  }
  if (tools.length > 0) {
    return `Propose adding it with \`${PROPOSE_TOOL}\`: once the person accepts${account === "none" ? " and an account of theirs is connected" : ""}, its tools are yours from the next message.`;
  }
  if (pendingTools > 0) {
    return "Every tool its server lists waits for the approval of someone who manages the organization's integrations: tell the person.";
  }
  if (source !== "remote") {
    return "Its tools are not declared: the person adds it themselves, on the page of their assistant.";
  }
  return account === "none"
    ? `Its tools are not known until an account is connected: offer to connect one (\`initiateIntegrationConnect\`), then propose adding it with \`${PROPOSE_TOOL}\`.`
    : `Its server was not listed yet: propose adding it with \`${PROPOSE_TOOL}\`.`;
}

function item(integration: AddableIntegration, ofAssistant: boolean) {
  const {
    integration_package_id: id,
    display_name,
    description,
    onList,
    active,
    account,
    pendingTools,
  } = integration;
  return {
    id,
    display_name,
    ...(description ? { description: excerpt(description) } : {}),
    on_list: onList,
    active,
    account,
    ...(pendingTools > 0 ? { pending_approval: pendingTools } : {}),
    next_step: nextStep(integration, ofAssistant),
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
