// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { SpaceMemberObject } from "../../hooks/use-space-members";
import { connectableMembers } from "../connection-request-recipients";

const member = (userId: string, role: SpaceMemberObject["role"]): SpaceMemberObject => ({
  object: "space_member",
  userId,
  name: userId,
  email: null,
  org_role: "member",
  source: "explicit",
  role,
  createdAt: null,
});

const roles = [
  { kind: "preset", key: "runner", id: null, permissions: ["integrations:connect"] },
  { kind: "preset", key: "viewer", id: null, permissions: ["integrations:read"] },
  { kind: "custom", key: null, id: "c1", permissions: ["integrations:connect"] },
] as unknown as Parameters<typeof connectableMembers>[1];

const members = [
  member("runner", { preset_role: "runner", name: "Runner" }),
  member("viewer", { preset_role: "viewer", name: "Viewer" }),
  member("custom", { custom_role_id: "c1", name: "Mine" }),
  member("implicit", null),
];

describe("connectableMembers", () => {
  it("keeps the members whose role holds integrations:connect, and those whose role is unknown", () => {
    expect(connectableMembers(members, roles).map((m) => m.userId)).toEqual([
      "runner",
      "custom",
      "implicit",
    ]);
  });

  it("keeps everyone when the roles cannot be read: the server refuses who cannot connect", () => {
    expect(connectableMembers(members, undefined)).toHaveLength(4);
  });
});
