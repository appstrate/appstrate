// SPDX-License-Identifier: Apache-2.0

import { Pencil, Pin, PinOff } from "lucide-react";
import type { MenuAction } from "../../lib/menu-action";
import type { SettingLevel } from "../../lib/setting-level";
import type { EditorPin } from "../integration-detail/pin-editor";

/**
 * « Retirer » on an own pin: offered, disabled while what it falls back to is unread, or replaced
 * by the organization's pin's « Rétablir » (`OrganizationPinNote`), the same deletion.
 */
export type PinRemoval = "offered" | "waiting" | "replaced";

interface PinActionsEditor {
  level: SettingLevel;
  edit: ((pin: EditorPin) => void) | undefined;
  add: ((agentId?: string) => void) | undefined;
  override?: ((pin: EditorPin) => void) | undefined;
  remove: (pin: EditorPin) => void;
  /** Offered when absent (the organization's level falls back on no other pin). */
  removal?: (pin: EditorPin) => PinRemoval;
}

/** A pin the editor's level inherits (the organization's, read in a space), not its own. */
export function isInherited(pin: EditorPin, level: SettingLevel): boolean {
  return pin.level !== level;
}

/**
 * Opening a pin at the editor's level: its own is edited, an inherited one opens the level's own,
 * prefilled with it, except for an agent not active in the space, which the server refuses to pin.
 * Undefined until the editor can open its form (the connections loaded). The row click and the
 * menu both go through it.
 */
export function openPin(
  pin: EditorPin,
  editor: PinActionsEditor,
  agentActive: boolean,
): (() => void) | undefined {
  const { edit, override } = editor;
  if (!isInherited(pin, editor.level)) return edit && (() => edit(pin));
  return agentActive && override ? () => override(pin) : undefined;
}

/**
 * « Définir des connexions spécifiques » when the agent has no pin at the editor's level (none, or
 * one it inherits), else « Modifier » and « Retirer » its own: the same three names at both levels.
 * No « Définir » for an agent not active in the space (`agentActive: false`), which the server
 * refuses to pin; removing only opens the confirmation, and goes where the organization's pin
 * takes over (`removal`). Test ids end with `testKey`.
 */
export function pinRowActions({
  t,
  testKey,
  agentPackageId,
  pin,
  agentActive = true,
  editor,
}: {
  t: (key: string) => string;
  testKey: string;
  agentPackageId: string;
  /** This agent's pin of the integration, if any. */
  pin: EditorPin | undefined;
  /** Whether the agent is active in the space; the organization's level has no such condition. */
  agentActive?: boolean;
  editor: PinActionsEditor;
}): MenuAction[] {
  if (!pin || isInherited(pin, editor.level)) {
    const { add } = editor;
    const open = pin ? openPin(pin, editor, agentActive) : add && (() => add(agentPackageId));
    return [
      {
        id: "impose",
        label: t("agents:detail.connectionsTable.imposeConnections"),
        icon: Pin,
        onSelect: open,
        disabled: !open,
        hidden: !agentActive,
        testId: `pin-impose-${testKey}`,
      },
    ];
  }
  const edit = openPin(pin, editor, agentActive);
  const removal = editor.removal?.(pin) ?? "offered";
  return [
    {
      id: "edit-pin",
      label: t("agents:detail.connectionsTable.editImposed"),
      icon: Pencil,
      onSelect: edit,
      disabled: !edit,
      testId: `pin-edit-${testKey}`,
    },
    {
      id: "remove-pin",
      label: t("agents:detail.connectionsTable.removePin"),
      icon: PinOff,
      onSelect: removal === "offered" ? () => editor.remove(pin) : undefined,
      disabled: removal === "waiting",
      hidden: removal === "replaced",
      destructive: true,
      testId: `pin-remove-${testKey}`,
    },
  ];
}
