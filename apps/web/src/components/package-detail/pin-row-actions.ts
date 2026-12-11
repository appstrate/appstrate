// SPDX-License-Identifier: Apache-2.0

import { Pencil, Pin, PinOff } from "lucide-react";
import type { MenuAction } from "../../lib/menu-action";
import type { SettingLevel } from "../../lib/setting-level";
import type { EditorPin } from "../integration-detail/use-pin-editor";

interface PinActionsEditor {
  level: SettingLevel;
  edit: ((pin: EditorPin) => void) | undefined;
  add: ((agentId?: string) => void) | undefined;
  override?: ((pin: EditorPin) => void) | undefined;
  remove: (pin: EditorPin) => void;
}

/** A pin the editor's level inherits (the organization's, read in a space), not its own. */
export function isInherited(pin: EditorPin, level: SettingLevel): boolean {
  return pin.level !== level;
}

/**
 * Opening a pin at the editor's level: its own is edited, an inherited one opens the level's own,
 * prefilled with it. Undefined until the editor can open its form (the connections loaded).
 */
export function openPin(pin: EditorPin, editor: PinActionsEditor): (() => void) | undefined {
  const open = isInherited(pin, editor.level) ? editor.override : editor.edit;
  return open && (() => open(pin));
}

/**
 * « Définir des connexions spécifiques » when the agent has no pin at the editor's level (none, or
 * one it inherits), else « Modifier » and « Retirer » its own: the same three names at both levels.
 * No « Définir » for an agent not active in the space (`agentActive: false`), which the server
 * refuses to pin; removing only opens the confirmation. Test ids end with `testKey`.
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
    const open = pin ? openPin(pin, editor) : add && (() => add(agentPackageId));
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
  const edit = openPin(pin, editor);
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
      onSelect: () => editor.remove(pin),
      destructive: true,
      testId: `pin-remove-${testKey}`,
    },
  ];
}
