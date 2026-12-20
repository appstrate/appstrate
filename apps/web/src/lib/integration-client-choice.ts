// SPDX-License-Identifier: Apache-2.0

/**
 * The OAuth client chosen at connect time, by someone who manages the target's clients: when the
 * choice is offered, which clients and which one is preselected, and the connect request's body.
 */

import type { IntegrationClientList } from "../hooks/use-integrations";
import { clientRows, spaceDefaultChoices, type DefaultClientChoice } from "./integration-clients";

/**
 * Whether a connect entry waits for its client lists: they are read only by whoever may choose
 * (`reading`), and until they answer a click could not ask which client.
 */
export function clientListsLoading(
  reading: boolean,
  results: readonly { isPending: boolean }[],
): boolean {
  return reading && results.some((result) => result.isPending);
}

/** The clients a connect may go through and the one it uses without a choice. */
export interface ClientChoiceOptions {
  choices: DefaultClientChoice[];
  defaultRef: string | null;
}

/**
 * Clients usable at the connect's target space: every usable client reaching it, the space's
 * effective default preselected; while the organization enforces its default, that client alone
 * (the server refuses any other). A reconnect's list arrives already filtered by the server.
 */
export function clientChoiceOptions(list: IntegrationClientList): ClientChoiceOptions {
  const choices = spaceDefaultChoices(clientRows(list, undefined));
  return {
    choices: list.default_enforced
      ? choices.filter((choice) => choice.clientRef === list.org_default_ref)
      : choices,
    defaultRef: list.default?.client_ref ?? null,
  };
}

/**
 * Whether the connect asks which client first: only someone the server would let choose
 * (`mayChoose`), on an oauth2 auth whose client an admin registers, with at least two to pick from.
 */
export function clientChoiceOffered(input: {
  mayChoose: boolean;
  oauth2: boolean;
  autoProvisioned: boolean;
  choices: readonly DefaultClientChoice[];
}): boolean {
  return input.mayChoose && input.oauth2 && !input.autoProvisioned && input.choices.length >= 2;
}

/** The client preselected: the default when it may be chosen, else the first. */
export function initialClientChoice({ choices, defaultRef }: ClientChoiceOptions): string {
  return choices.find((c) => c.clientRef === defaultRef)?.clientRef ?? choices[0]?.clientRef ?? "";
}

/** The client in the field: the one picked while the list still offers it, else the preselected one. */
export function selectedClientChoice(options: ClientChoiceOptions, picked: string | null): string {
  return picked && options.choices.some((choice) => choice.clientRef === picked)
    ? picked
    : initialClientChoice(options);
}

/** The reference to send: none when the default is kept, so the server applies its own rule. */
export function clientChoiceRef(selected: string, defaultRef: string | null): string | undefined {
  return selected && selected !== defaultRef ? selected : undefined;
}

export interface ConnectSessionInput {
  scopes?: string[];
  connectionId?: string;
  clientRef?: string;
}

/** The body of the hosted-connect session request; each field is present only when set. */
export function connectSessionBody(input: ConnectSessionInput) {
  return {
    ...(input.scopes ? { scopes: input.scopes } : {}),
    ...(input.connectionId ? { connection_id: input.connectionId } : {}),
    ...(input.clientRef ? { client_ref: input.clientRef } : {}),
  };
}
