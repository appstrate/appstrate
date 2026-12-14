// SPDX-License-Identifier: Apache-2.0

/**
 * The pin form replacing an inherited organization pin with the space's own: the consequence it
 * announces starts from the organization's pin in force, not from no pin.
 */

import { describe, expect, it } from "bun:test";
import type { ReactNode } from "react";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const i18nModule = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { findElement } = await import("../../../test/testid-walker.tsx");
const { PinFormFields, PinFormModal } = await import("../pin-editor.tsx");

await i18nModule.i18nReady;

const AGENT = "@acme/ops";
const WEB = "11111111-1111-4111-8111-111111111111";
const WEB_CONNECTION = {
  id: WEB,
  label: "Web",
  account_id: "web@acme.test",
  owner_name: "Moi",
  shared_here: true,
} as never;

/** The verdict of the space's form opened over the organization's pin, its mode set to « exact ». */
function overriding(allowAdditions: boolean) {
  let tree: ReactNode = null;
  let edited = false;
  function Probe(): null {
    tree = PinFormModal({
      packageId: "@acme/gmail",
      level: "space",
      pin: null,
      prefill: {
        agent_package_id: AGENT,
        connection_ids: [WEB],
        allow_additional_connections: allowAdditions,
        level: "organization",
      },
      agents: [{ agent_package_id: AGENT, display_name: "Ops" }],
      agentId: AGENT,
      connections: [WEB_CONNECTION],
      enforcedDefault: false,
      onClose: () => {},
    });
    if (!edited) {
      edited = true;
      fieldsOf(tree)?.props.onChange({ chosenMode: "exact" });
    }
    return null;
  }
  render(<Probe />);
  return fieldsOf(tree)?.props.verdict;
}

const fieldsOf = (tree: ReactNode) =>
  findElement<Parameters<typeof PinFormFields>[0]>(tree, (el) => el.type === PinFormFields);

describe("the space's own pin replacing the organization's", () => {
  it("announces the move from the organization's pin, the write still the space's own", () => {
    // « Plus » to « exact »: schedules whose overrides add connections fail.
    expect(overriding(true)).toMatchObject({
      mode: "exact",
      savable: true,
      consequence: "clears_choices_and_schedules",
    });
    // « Exact » over « exact » clears nothing new.
    expect(overriding(false)).toMatchObject({ savable: true, consequence: null });
  });
});
