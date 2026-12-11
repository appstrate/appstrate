// SPDX-License-Identifier: Apache-2.0

import { Pencil, Pin, PinOff } from "lucide-react";
import type { MenuAction } from "../../lib/menu-action";
import type { SettingLevel } from "../../lib/setting-level";
import type { EditorPin, PinEditor } from "../integration-detail/use-pin-editor";

/** The `agents` label of each action, by the level the editor writes. */
const ACTION_KEYS = {
  space: {
    set: "detail.connectionsTable.imposeConnections",
    edit: "detail.connectionsTable.editImposed",
    remove: "detail.connectionsTable.removePin",
  },
  organization: {
    set: "detail.connectionsTable.setOrganization",
    edit: "detail.connectionsTable.editOrganization",
    remove: "detail.connectionsTable.removeOrganization",
  },
} as const satisfies Record<SettingLevel, Record<"set" | "edit" | "remove", string>>;

/**
 * Setting a pin at the editor's level when the agent has none there, or inherits the
 * organization's (the space's own, from the organization's set), else editing or removing its own.
 * No « Définir » for an agent not active in the space, which the server refuses to pin; editing
 * waits for the connections; removing only opens the confirmation.
 */
export function pinRowActions({
  t,
  integrationId,
  agentPackageId,
  pin,
  agentActive,
  editor: { level, edit, add, override, remove },
}: {
  t: (key: string) => string;
  integrationId: string;
  agentPackageId: string;
  /** This agent's pin of the integration, if any. */
  pin: EditorPin | undefined;
  /** Whether the agent is among the integration's consuming agents (active in the space). */
  agentActive: boolean;
  editor: Pick<PinEditor, "level" | "edit" | "add" | "override" | "remove">;
}): MenuAction[] {
  const keys = ACTION_KEYS[level];
  if (!pin || pin.level !== level) {
    const open = pin ? override && (() => override(pin)) : add && (() => add(agentPackageId));
    return [
      {
        id: "impose",
        label: t(keys.set),
        icon: Pin,
        onSelect: open,
        disabled: !open,
        hidden: !agentActive,
        testId: `pin-impose-${integrationId}`,
      },
    ];
  }
  return [
    {
      id: "edit-pin",
      label: t(keys.edit),
      icon: Pencil,
      onSelect: edit ? () => edit(pin) : undefined,
      disabled: !edit,
      testId: `pin-edit-${integrationId}`,
    },
    {
      id: "remove-pin",
      label: t(keys.remove),
      icon: PinOff,
      onSelect: () => remove(pin),
      destructive: true,
      testId: `pin-remove-${integrationId}`,
    },
  ];
}
