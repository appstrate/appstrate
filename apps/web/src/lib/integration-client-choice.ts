// SPDX-License-Identifier: Apache-2.0

/**
 * The OAuth client chosen at connect time, by someone who manages the target's clients: when the
 * choice is offered, which clients and which one is preselected, and the connect request's body.
 */

import type { IntegrationClientList } from "../hooks/use-integrations";
import {
  mergeClientTiers,
  orgDefaultChoices,
  spaceDefaultChoices,
  type DefaultClientChoice,
} from "./integration-clients";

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
 * Clients usable at the connect's target. A space target offers every usable client and defaults to
 * the space's effective default; an organization-level reconnect offers the org's own and defaults
 * to the org default. While the organization enforces its default, that client alone: the server
 * refuses any other.
 */
export function clientChoiceOptions(
  list: IntegrationClientList,
  orgLevel: boolean,
): ClientChoiceOptions {
  const options = allClientChoices(list, orgLevel);
  return list.default_enforced
    ? {
        ...options,
        choices: options.choices.filter((choice) => choice.clientRef === list.org_default_ref),
      }
    : options;
}

function allClientChoices(list: IntegrationClientList, orgLevel: boolean): ClientChoiceOptions {
  return orgLevel
    ? {
        choices: orgDefaultChoices(mergeClientTiers([], list.clients, list)),
        defaultRef: list.org_default_ref,
      }
    : {
        choices: spaceDefaultChoices(mergeClientTiers(list.clients, undefined, list)),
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
  forceAccountSelect?: boolean;
  connectionId?: string;
  clientRef?: string;
}

/** The body of the hosted-connect session request; each field is present only when set. */
export function connectSessionBody(input: ConnectSessionInput) {
  return {
    ...(input.scopes ? { scopes: input.scopes } : {}),
    ...(input.forceAccountSelect ? { force_account_select: true as const } : {}),
    ...(input.connectionId ? { connection_id: input.connectionId } : {}),
    ...(input.clientRef ? { client_ref: input.clientRef } : {}),
  };
}
