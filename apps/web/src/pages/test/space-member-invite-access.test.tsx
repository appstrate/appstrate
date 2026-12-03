// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { $api, type components } from "../../api/client.ts";
import { RouteGate } from "../../components/route-gate.tsx";
import { WorkspaceSettingsMembersPage } from "../workspace-settings/members.tsx";
import { spaceMemberRemoval } from "../org-settings/rbac-deeds.ts";
import { orgStore } from "../../stores/org-store.ts";
import { spaceStore } from "../../stores/space-store.ts";
import { render } from "../../test/render.tsx";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

// `RouteGate` reads the module flags off `window.__APP_CONFIG__`.
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

// The assertions read French copy: pin it rather than inherit a neighbour's language.
await i18nReady;
await i18n.changeLanguage("fr");

function pageFor(
  permissions: string[],
  cached = true,
  options: {
    memberOrgRole?: components["schemas"]["SpaceMemberObject"]["org_role"];
    memberSource?: components["schemas"]["SpaceMemberObject"]["source"];
    visibility?: components["schemas"]["SpaceObject"]["visibility"];
    rolesError?: boolean;
    orgPermissions?: string[];
    invitations?: components["schemas"]["OrgInvitationInfo"][];
    personal?: boolean;
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  const org: components["schemas"]["Organization"] = {
    id: "org_inviter",
    name: "Inviter",
    slug: "inviter",
    icon: null,
    color: null,
    role: "guest",
    deleting_at: null,
    permissions: options.orgPermissions ?? [],
    createdAt: "2026-09-05T00:00:00Z",
  };
  const space: components["schemas"]["SpaceObject"] = {
    object: "space",
    shows_studio: true,
    id: "spc_inviter",
    orgId: org.id,
    name: "Inviter space",
    icon: null,
    color: null,
    isDefault: !options.personal,
    settings: {},
    visibility: options.visibility ?? (options.personal ? "private" : "open"),
    default_role: "viewer",
    credential_proxy_open: true,
    personal: options.personal ?? false,
    access: "member",
    role: null,
    permissions: [...org.permissions, ...permissions],
    created_by: null,
    createdAt: org.createdAt,
    updatedAt: org.createdAt,
  };
  // SSR reads Zustand's hydration snapshot, rather than its live browser state.
  // Only the selected IDs are supplied; permissions still come from the real queries.
  const orgSnapshot = spyOn(orgStore, "getInitialState").mockReturnValue({
    ...orgStore.getInitialState(),
    id: org.id,
  });
  const spaceSnapshot = spyOn(spaceStore, "getInitialState").mockReturnValue({
    ...spaceStore.getInitialState(),
    id: space.id,
  });
  const header = { "X-Org-Id": org.id };
  queryClient.setQueryData(["orgs"], [org]);
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/spaces", { params: { header } }).queryKey,
    { object: "list", data: [space], hasMore: false },
  );
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/spaces/{id}", { params: { path: { id: space.id }, header } })
      .queryKey,
    space,
  );
  if (options.rolesError) {
    const rolesKey = $api.queryOptions("get", "/api/spaces/{id}/roles", {
      params: { path: { id: space.id }, header },
    }).queryKey;
    queryClient.setQueryData(rolesKey, { object: "list", data: [], hasMore: false });
    queryClient
      .getQueryCache()
      .find({ queryKey: rolesKey })!
      .setState({
        data: undefined,
        status: "error",
        error: new Error("Catalog unavailable"),
        fetchStatus: "idle",
      });
  }
  if (options.invitations) {
    const detail: components["schemas"]["OrgDetail"] = {
      id: org.id,
      name: org.name,
      slug: org.slug,
      icon: null,
      color: null,
      createdAt: org.createdAt,
      storage: { used_bytes: 0, limit_bytes: null, effective_limit_bytes: null },
      members: [],
      invitations: options.invitations,
    };
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/orgs/{orgId}", { params: { path: { orgId: org.id } } })
        .queryKey,
      detail,
    );
  }
  const membersKey = $api.queryOptions("get", "/api/spaces/{id}/members", {
    params: { path: { id: space.id }, header },
  }).queryKey;
  const member: components["schemas"]["SpaceMemberObject"] = {
    object: "space_member",
    userId: "usr_private",
    name: "Private cached member",
    email: "private@example.com",
    org_role: options.memberOrgRole ?? "guest",
    source: options.memberSource ?? "explicit",
    role:
      options.memberSource === "org_role"
        ? { preset_role: "admin", name: "admin" }
        : { preset_role: "viewer", name: "viewer" },
    createdAt: null,
  };
  if (cached)
    queryClient.setQueryData(membersKey, { object: "list", data: [member], hasMore: false });
  try {
    const html = render(
      <RouteGate path="/workspace-settings/members" pending={null}>
        <WorkspaceSettingsMembersPage />
      </RouteGate>,
      { queryClient },
    );
    const membersQuery = queryClient.getQueryCache().find({ queryKey: membersKey });
    const queryOptions = membersQuery?.options;
    return {
      html,
      queryEnabled: queryOptions && "enabled" in queryOptions ? queryOptions.enabled : undefined,
    };
  } finally {
    orgSnapshot.mockRestore();
    spaceSnapshot.mockRestore();
  }
}

describe("invite-only space member access", () => {
  it("opens the add action but disables member fetching and hides previously cached rows", () => {
    const result = pageFor(["space-members:invite"]);
    expect(result.html).toContain("data-page-actions-trigger");
    expect(result.queryEnabled).toBe(false);
    expect(result.html).not.toContain("Private cached member");
    expect(result.html).not.toContain("private@example.com");
    expect(result.html).not.toContain("<table");
  });

  it("does not block the invite action behind a member loading or empty state", () => {
    const result = pageFor(["space-members:invite"], false);
    expect(result.html).toContain("data-page-actions-trigger");
    expect(result.queryEnabled).toBe(false);
    expect(result.html).not.toContain("<table");
  });

  it("still loads and renders members for readers, without offering an invite action", () => {
    const result = pageFor(["space-members:read"]);
    expect(result.html).toContain("Private cached member");
    expect(result.html).toContain("Attribué");
    expect(result.queryEnabled).toBe(true);
    expect(result.html).not.toContain("data-page-actions-trigger");
  });

  it("does not mount the member page in a personal space, whatever its owner holds", () => {
    // The owner holds the admin preset there; the server still answers 409
    // `personal_space_has_no_members` to every member write.
    const result = pageFor(
      ["space-members:read", "space-members:invite", "space-members:change-role"],
      true,
      { personal: true },
    );
    expect(result.html).not.toContain('data-testid="add-space-member-button"');
    expect(result.html).not.toContain("Private cached member");
    expect(result.queryEnabled).toBeUndefined();
  });

  it("refuses a caller holding neither permission before mounting the member page", () => {
    const result = pageFor([], false);
    expect(result.html).not.toContain("data-page-actions-trigger");
    expect(result.html).not.toContain("Private cached member");
    expect(result.queryEnabled).toBeUndefined();
  });

  it("labels removal as restoring the default only for standard users in an open space", () => {
    // The deed sits in the row's menu, which a static render leaves closed:
    // the menu is proven on the page, what it says by the decision itself.
    const permissions = ["space-members:read", "space-members:remove"];
    expect(pageFor(permissions).html).toContain("Plus d’actions pour Private cached member");
    const seat = { source: "explicit" as const };
    const open = { canRemove: true, visibility: "open" as const };
    expect(spaceMemberRemoval({ ...seat, org_role: "member" }, open)).toBe("reset");
    expect(spaceMemberRemoval({ ...seat, org_role: "guest" }, open)).toBe("remove");
    expect(
      spaceMemberRemoval(
        { ...seat, org_role: "member" },
        { canRemove: true, visibility: "closed" },
      ),
    ).toBe("remove");
    expect(
      spaceMemberRemoval({ ...seat, org_role: "member" }, { canRemove: false, visibility: "open" }),
    ).toBeNull();
    expect(spaceMemberRemoval({ source: "open_space", org_role: "member" }, open)).toBeNull();
  });

  it("names an organization role's reach without borrowing the space admin preset label", () => {
    const html = pageFor(["space-members:read"], true, {
      memberOrgRole: "owner",
      memberSource: "org_role",
    }).html;
    expect(html).toContain("Propriétaire de l'organisation");
    expect(html).toContain("Rôle d'organisation");
    expect(html).not.toContain("Administrateur de l'espace");
  });

  it("lists the pending invitations that target this space, and only for organization inviters", () => {
    const invitations: components["schemas"]["OrgInvitationInfo"][] = [
      {
        id: "inv_here",
        email: "guest-here@example.com",
        role: "guest",
        space_assignments: [{ spaceId: "spc_inviter", preset_role: "viewer" }],
        token: "tok_here",
        status: "pending",
        expiresAt: "2026-09-12T00:00:00Z",
        createdAt: "2026-09-05T00:00:00Z",
      },
      {
        id: "inv_elsewhere",
        email: "guest-elsewhere@example.com",
        role: "guest",
        space_assignments: [{ spaceId: "spc_other", preset_role: "viewer" }],
        token: "tok_elsewhere",
        status: "pending",
        expiresAt: "2026-09-12T00:00:00Z",
        createdAt: "2026-09-05T00:00:00Z",
      },
    ];
    const inviter = pageFor(["space-members:read"], true, {
      orgPermissions: ["members:invite"],
      invitations,
    }).html;
    expect(inviter).toContain('aria-label="Invitations"');
    expect(inviter).toContain("guest-here@example.com");
    expect(inviter).not.toContain("guest-elsewhere@example.com");
    const reader = pageFor(["space-members:read"], true, { invitations }).html;
    expect(reader).not.toContain('aria-label="Invitations"');
    expect(reader).not.toContain("guest-here@example.com");
  });

  it("says a declined invitation is declined under its address and keeps its expiry date", () => {
    const invitations: components["schemas"]["OrgInvitationInfo"][] = [
      {
        id: "inv_declined",
        email: "declined@example.com",
        role: "guest",
        space_assignments: [{ spaceId: "spc_inviter", preset_role: "viewer" }],
        token: "tok_declined",
        status: "declined",
        expiresAt: "2026-09-12T00:00:00Z",
        createdAt: "2026-09-05T00:00:00Z",
      },
    ];
    const html = pageFor(["space-members:read"], true, {
      orgPermissions: ["members:invite"],
      invitations,
    }).html;
    // The badge follows the address in its cell; the date stays under « Expire le ».
    expect(html).toMatch(/declined@example\.com<\/span><div[^>]*>Refusée</);
    expect(html).toContain("12/09/2026");
  });

  it("reports role catalog errors with a retry while keeping readable members visible", () => {
    const result = pageFor(["space-members:read", "space-members:invite"], true, {
      rolesError: true,
    });
    expect(result.html).toContain("Impossible de charger les rôles disponibles.");
    expect(result.html).toContain("Réessayer");
    expect(result.html).toContain("Private cached member");
    expect(result.html).not.toContain('aria-label="Rôle de Private cached member');
  });
});
