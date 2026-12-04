// SPDX-License-Identifier: Apache-2.0

/**
 * The steps of « Ajouter une configuration » (service, connection, models) as a pure transition
 * function, so the rule that decides where a close leads is tested without a DOM: only an explicit
 * outcome advances, a cancel ends the flow wherever it happens.
 */

import {
  hasChoices,
  type ConnectChoice,
  type ConnectChoices,
  type MadeConnection,
  type ModelConfigInfo,
} from "./model-configs";

export type AddConfigStep =
  | { at: "service" }
  | { at: "connect"; config: ModelConfigInfo; choices: ConnectChoices }
  /** `keyId`: the key the connect step just made, which a listing asks with. */
  | { at: "models"; config: ModelConfigInfo; keyId: string | null };

export type AddConfigEvent =
  /** `choices`: the ways to connect the new configuration; none goes straight to the models. */
  | { kind: "created"; config: ModelConfigInfo; choices: readonly ConnectChoice[] }
  | { kind: "connected"; connection: MadeConnection }
  /** An explicit « later »: the configuration stays « À connecter ». */
  | { kind: "skipped" }
  | { kind: "cancelled" }
  | { kind: "saved" };

/**
 * `null` ends the flow. An event the current step cannot produce returns the step unchanged.
 * It judges the step it is given (the caller's latest render): it cannot tell a callback of a
 * step already left.
 */
export function nextAddConfigStep(
  step: AddConfigStep,
  event: AddConfigEvent,
): AddConfigStep | null {
  if (event.kind === "cancelled") return null;
  switch (step.at) {
    case "service":
      if (event.kind !== "created") return step;
      return hasChoices(event.choices)
        ? { at: "connect", config: event.config, choices: event.choices }
        : { at: "models", config: event.config, keyId: null };
    case "connect":
      if (event.kind === "connected") {
        const { id, authMode } = event.connection;
        return { at: "models", config: step.config, keyId: authMode === "api_key" ? id : null };
      }
      if (event.kind === "skipped") return { at: "models", config: step.config, keyId: null };
      return step;
    case "models":
      return event.kind === "saved" ? null : step;
  }
}
