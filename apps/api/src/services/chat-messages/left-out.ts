// SPDX-License-Identifier: Apache-2.0

/**
 * What a message goes without of its assistant's list, as its model is told it: which integration,
 * why, and what puts it back. A text holds nothing minted for the occasion (a link, an expiry):
 * told once, it is told again only when it changes.
 */

import { UNAVAILABLE_INTEGRATION_REASONS } from "@appstrate/afps-runtime/bundle";
import type { ResolutionFieldError } from "@appstrate/core/api-errors";
import { getErrorMessage } from "@appstrate/core/errors";
import type { DroppedIntegration } from "../integration-spawn-resolver.ts";

/** Why an integration is left out and what puts it back, by its id. */
export type LeftOutIntegrations = Map<string, string>;

const ON_THE_PAGE = "The user settles it on their assistant's page, under its integrations.";

export const LEFT_OUT_HEADING = "## Integrations missing from your list";

/** `leftOut`: `"no_agents_run"` when the person may run no agent in their own space. */
export function leftOutSection(leftOut: ReadonlyMap<string, string> | "no_agents_run"): string {
  if (leftOut === "no_agents_run") {
    return `${LEFT_OUT_HEADING}\n\nThe user's role gives them no \`agents:run\` in their personal space, so you hold no tool of the integrations they gave you, only Appstrate's own. An administrator of the organization changes that role.`;
  }
  if (leftOut.size === 0) return "";
  return [
    `${LEFT_OUT_HEADING}\n\nThe user gave you these integrations too, and you hold no tool of them now. When a request needs one, tell the user what puts it back, and offer to do it where you can.`,
    [...leftOut].map(([id, why]) => `- \`${id}\`: ${why}`).join("\n"),
  ].join("\n\n");
}

/** Left out on the connection cascade's verdict: an error, or a gap a run starts without. */
export function leftOutOnConnection(item: ResolutionFieldError): string {
  const mine = item.owned_by_actor === true && !item.remedy;
  switch (item.code) {
    case "not_connected":
      return `no account of the user's is connected to it. Connecting one${connectTarget(item)} puts it back.`;
    case "auth_key_mismatch":
      return `the user's accounts use another authentication than the one it is set to. Connecting one${connectTarget(item)} puts it back.`;
    case "needs_reconnection":
      return `its account no longer signs in. ${mine ? `Reconnecting it${connectTarget(item)} puts it back.` : `Its owner reconnects it. ${ON_THE_PAGE}`}`;
    case "insufficient_scopes":
      return `its account lacks permissions its tools need. ${mine ? `Reconnecting it${connectTarget(item)} puts it back.` : ON_THE_PAGE}`;
    case "must_choose_connection":
      return `several accounts could serve it and none is chosen. ${ON_THE_PAGE}`;
    case "integration_not_active":
      return "it is switched off in the user's personal space. Switching it on there puts it back.";
    case "integration_unbound":
      return `it is set to use no account. ${ON_THE_PAGE}`;
    default:
      return `${item.message.replace(/[;.][^;.]*without it\.$|\.$/, "")}. ${ON_THE_PAGE}`;
  }
}

/** What starting its connection takes. */
function connectTarget({
  code,
  auth_key,
  connection_id,
  required_scopes = [],
}: ResolutionFieldError): string {
  const facts = [
    ...(auth_key ? [`auth \`${auth_key}\``] : []),
    ...(connection_id && code !== "not_connected" ? [`connection \`${connection_id}\``] : []),
    ...(required_scopes.length > 0 ? [`scopes \`${required_scopes.join(" ")}\``] : []),
  ];
  return facts.length > 0 ? ` (${facts.join(", ")})` : "";
}

/** Left out by the spawn resolver, for the reason a run's prompt gives of the same. */
export const leftOutOnSpawn = ({ reason }: DroppedIntegration): string =>
  `${UNAVAILABLE_INTEGRATION_REASONS[reason]}. ${ON_THE_PAGE}`;

export const leftOutOnPackage = (message: string): string =>
  `${message.replace(/\.$/, "")}. ${ON_THE_PAGE}`;

export const leftOutOnVersion = (versionSpec: string): string =>
  `no published version of it answers \`${versionSpec}\`. ${ON_THE_PAGE}`;

export const WITHOUT_SANDBOX =
  "it runs in a sandbox, and this Appstrate instance has none. An administrator of the instance enables one.";

export const OWN_SERVER =
  "it reaches this Appstrate instance itself, beyond the space this conversation is limited to. The user lifts the limit in the composer.";

/** What did not start in time for the message, in its instructions alone. */
export function notStartedText(
  absent: readonly { integrationId: string; error: unknown }[],
): string {
  return absent
    .map(({ integrationId, error }) =>
      error === null
        ? `The integration \`${integrationId}\` is still starting: you hold no tool of it in this message, and the next one should.`
        : `The integration \`${integrationId}\` did not start, so you hold no tool of it in this message: ${getErrorMessage(error)}`,
    )
    .join("\n");
}
