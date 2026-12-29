// SPDX-License-Identifier: Apache-2.0

import type { LibraryPackageItem } from "../hooks/use-library.ts";

/** A full organization-library entry: a skill at home in `spc_a`, writable, in no offer. */
export function libraryItem(overrides: Partial<LibraryPackageItem> = {}): LibraryPackageItem {
  return {
    id: "@acme/notes",
    type: "skill",
    source: "local",
    name: "Notes",
    description: "",
    icon: null,
    source_kind: null,
    replaced_by: null,
    home_space_id: "spc_a",
    home_writable: true,
    home_deletable: true,
    access: { all_team_spaces: false, space_ids: [] },
    allowed_actions: ["set_axis", "choose_spaces"],
    active_by_default: false,
    activation: [],
    used_by_agents: 0,
    is_assistant: false,
    placements: [{ space_id: "spc_a", via: "home", state: "active", shared_by: null }],
    ...overrides,
  };
}
