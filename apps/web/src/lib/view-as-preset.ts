// SPDX-License-Identifier: Apache-2.0

import type { ViewAsOrgRole } from "@appstrate/core/permissions";
import { chatRest, isSpaceId, studioPath } from "./addresses";
import { catalogRoleValue, type RoleObject } from "../hooks/use-roles";

/** What a role's row asks the preview dialog to start from. */
export type ViewAsPreset = { kind: "org"; role: ViewAsOrgRole } | { kind: "space"; key: string };

/** The dialog's "no space" value: not the empty string, which a `Select` reads as no choice. */
export const VIEW_AS_NO_SPACE = "none";

interface ViewAsSpace {
  id: string;
  visibility: "open" | "closed" | "private";
  default_role: string;
}

/**
 * The space the preview dialog shows, and the space role its preset asks for there,
 * judged in the home space. A Member reaches the home space when open, with its default
 * role; a Guest reaches nothing unasked. A picked space (even "no space") is the user's
 * own and carries no preset role. A home space the dialog does not offer (a personal
 * space) is no space.
 */
export function viewAsSpace(input: {
  preset: ViewAsPreset | null | undefined;
  homeSpaceId: string | null;
  spaces: readonly ViewAsSpace[] | undefined;
  pickedSpaceId: string | null;
}): { spaceId: string; presetRoleKey: string | undefined } {
  const { preset, spaces, pickedSpaceId } = input;
  const offered = !spaces || spaces.some((s) => s.id === input.homeSpaceId);
  const homeSpaceId = (offered && input.homeSpaceId) || VIEW_AS_NO_SPACE;
  const homeSpace = spaces?.find((s) => s.id === homeSpaceId);
  const presetSpaceId =
    preset?.kind !== "org"
      ? homeSpaceId
      : preset.role === "member" && homeSpace?.visibility === "open"
        ? homeSpace.id
        : VIEW_AS_NO_SPACE;
  if (pickedSpaceId !== null || presetSpaceId === VIEW_AS_NO_SPACE) {
    return { spaceId: pickedSpaceId ?? presetSpaceId, presetRoleKey: undefined };
  }
  return {
    spaceId: presetSpaceId,
    presetRoleKey:
      preset?.kind === "space"
        ? preset.key
        : preset?.kind === "org"
          ? homeSpace?.default_role
          : undefined,
  };
}

export function viewAsRoleValue(
  presetRoleKey: string | undefined,
  pickedRole: string | null,
  roles: RoleObject[] | undefined,
): string {
  if (pickedRole !== null) return pickedRole;
  const presetRole = presetRoleKey ? roles?.find((r) => r.key === presetRoleKey) : undefined;
  return presetRole ? catalogRoleValue(presetRole) : "";
}

/**
 * Where entering a preview lands: the persona's space (a persona is previewed in one space), in
 * the chat when it is entered from the chat, else on the Studio's dashboard; `null` when it names
 * none or the address names no organization.
 */
export function viewAsEntryPath(
  orgSlug: string | null,
  persona: { space: { spaceId: string } | null },
  fromChat = false,
): string | null {
  if (!orgSlug || !persona.space || !isSpaceId(persona.space.spaceId)) return null;
  return studioPath(
    { org: orgSlug, space: persona.space.spaceId },
    fromChat ? chatRest() : "dashboard",
  );
}
