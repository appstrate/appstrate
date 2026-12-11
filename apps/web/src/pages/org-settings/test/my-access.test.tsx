// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, spyOn } from "bun:test";
import type { ReactElement } from "react";
import { QueryClient } from "@tanstack/react-query";
import { $api, type components } from "../../../api/client.ts";
import { ApiError } from "../../../api/errors.ts";
import { OrgSettingsMyAccessPage, SpaceRights } from "../my-access.tsx";
import { orgSlugStore } from "../../../lib/request-scope.ts";
import { render } from "../../../test/render.tsx";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

await i18nReady;
await i18n.changeLanguage("fr");

type Space = components["schemas"]["SpaceObject"];
type Org = components["schemas"]["Organization"];
type Role = components["schemas"]["RoleObject"];

const MEMBER_ORG_PERMISSIONS = ["org:read", "members:read", "spaces:read", "roles:read"];
const GUEST_ORG_PERMISSIONS = ["org:read", "spaces:read"];

function orgFixture(role: Org["role"], permissions: string[]): Org {
  return {
    id: "org_access",
    name: "Access",
    slug: "access",
    icon: null,
    color: null,
    role,
    deleting_at: null,
    permissions,
    createdAt: "2026-12-01T00:00:00Z",
  };
}

function spaceFixture(overrides: Partial<Space> & Pick<Space, "id" | "name">): Space {
  return {
    object: "space",
    orgId: "org_access",
    icon: null,
    color: null,
    isDefault: false,
    settings: {},
    visibility: "open",
    default_role: "operator",
    credential_proxy_open: true,
    personal: false,
    access: "member",
    role: { preset_role: "operator", name: "operator" },
    permissions: [],
    shows_studio: true,
    created_by: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

const CUSTOM_ROLE: Role = {
  object: "role",
  kind: "custom",
  id: "srl_reviewer",
  key: "reviewer",
  name: "Relecteur",
  description: "Relit les runs de l'équipe.",
  permissions: ["runs:read-all"],
  shows_studio: true,
  unavailable_permissions: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};

/** A query client holding the org listing, `spaces`, and the role catalogue and vocabulary when given. */
function seeded(
  org: Org,
  spaces: Space[],
  catalogue?: Role[],
  vocabulary?: components["schemas"]["RoleVocabularyGroup"][],
): QueryClient {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  const header = { "X-Org-Id": org.id };
  queryClient.setQueryData(["orgs"], [org]);
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/spaces", { params: { header } }).queryKey,
    { object: "list", data: spaces, hasMore: false },
  );
  if (catalogue) {
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/roles", { params: { header } }).queryKey,
      { object: "list", data: catalogue, hasMore: false },
    );
  }
  if (vocabulary) {
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/roles/vocabulary", { params: { header } }).queryKey,
      { object: "list", data: vocabulary, hasMore: false },
    );
  }
  return queryClient;
}

/** `node` rendered at `org`'s « Moi ici » address (the server render reads the slug store's initial state). */
function renderIn(org: Org, node: ReactElement, queryClient: QueryClient) {
  const orgSnapshot = spyOn(orgSlugStore, "getInitialState").mockReturnValue({
    ids: { [org.slug]: org.id },
  });
  try {
    return render(node, { queryClient, initialEntries: [`/o/${org.slug}/me/access`] });
  } finally {
    orgSnapshot.mockRestore();
  }
}

/** The page, the listing holding `spaces`, with no space's rights addressed. */
function renderPage(org: Org, spaces: Space[], catalogue?: Role[]): string {
  return renderIn(org, <OrgSettingsMyAccessPage />, seeded(org, spaces, catalogue));
}

/**
 * The rights modal's body for `space`. The server render cannot mount `<Modal>` (an addressed
 * `?space=` would open it): the body is rendered on its own, as the page mounts it. Which space
 * the address opens is `useUrlModalTarget`'s over the enterable spaces (its own tests, and the
 * E2E).
 */
function renderRights(
  org: Org,
  space: Space,
  catalogue?: Role[],
  vocabulary?: components["schemas"]["RoleVocabularyGroup"][],
): string {
  return renderIn(
    org,
    <SpaceRights
      space={space}
      orgRole={org.role}
      orgPermissions={org.permissions}
      catalogueReadable={org.permissions.includes("roles:read")}
    />,
    seeded(org, [space], catalogue, vocabulary),
  );
}

/** The screen-reader answer of the matrix cell that follows `label` in `html`. */
function markOf(html: string, label: string): string | null {
  const at = html.indexOf(label);
  if (at < 0) return null;
  return /sr-only">([^<]*)</.exec(html.slice(at))?.[1] ?? null;
}

/** Marks `queryKey` as a refused read, as the query cache holds it after a failed fetch. */
function failed(queryClient: QueryClient, queryKey: readonly unknown[]) {
  queryClient
    .getQueryCache()
    .build(queryClient, { queryKey })
    .setState({
      status: "error",
      error: new ApiError("forbidden", "refused", 403),
      errorUpdateCount: 1,
      fetchStatus: "idle",
    });
}

const defaultSpace = spaceFixture({
  id: "spc_default",
  name: "Default",
  isDefault: true,
  // The org half rides on the space's set: it is not the role's to show.
  permissions: ["agents:read", "agents:run", "runs:read", ...MEMBER_ORG_PERMISSIONS],
});
const studio = spaceFixture({
  id: "spc_studio",
  name: "Studio",
  role: { preset_role: "builder", name: "builder" },
});
const closed = spaceFixture({
  id: "spc_closed",
  name: "Coffre",
  visibility: "closed",
  access: "none",
  role: null,
});
const reviewSpace = spaceFixture({
  id: "spc_review",
  name: "Revue",
  role: { custom_role_id: CUSTOM_ROLE.id!, name: CUSTOM_ROLE.name },
  permissions: ["runs:read-all"],
});

describe("« Mon accès »", () => {
  const member = orgFixture("member", MEMBER_ORG_PERMISSIONS);

  it("names the org role, then the role in every space the reader can enter, in no working space", () => {
    const html = renderPage(member, [defaultSpace, studio, closed]);
    // The org role and what it adds.
    expect(html).toContain(i18n.t("settings:myAccess.orgRoleTitle"));
    expect(html).toContain("Membre");
    expect(html).toContain(i18n.t("settings:orgSettings.roleHint.member"));
    // Every space the reader can enter, with its role and what it is; a closed one not joined is left out.
    expect(html).toContain(i18n.t("settings:myAccess.spacesTitle"));
    // A row opens its rights: the table says so, in words that fit a touch screen.
    expect(html).toContain("Choisissez un espace pour voir le détail de vos droits.");
    expect(html).toContain("Default");
    expect(html).toContain("Opérateur");
    expect(html).toContain(i18n.t("settings:roles.presetDesc.operator"));
    expect(html).toContain("Studio");
    expect(html).toContain("Créateur");
    expect(html).toContain(i18n.t("settings:roles.presetDesc.builder"));
    expect(html).not.toContain("Coffre");
    // No space's rights are drawn on the page itself.
    expect(html).not.toContain("Vos droits dans");
    // Each row opens that space's rights.
    expect(html).toContain('aria-label="Voir vos droits dans Default"');
    expect(html).toContain('aria-label="Voir vos droits dans Studio"');
  });

  it("says so when the reader can enter no space", () => {
    const html = renderPage(member, [closed]);
    expect(html).toContain(i18n.t("settings:myAccess.orgRoleTitle"));
    expect(html).toContain(i18n.t("settings:myAccess.noSpaces"));
    expect(html).not.toContain(i18n.t("settings:myAccess.spacesHint"));
    expect(html).not.toContain("Coffre");
  });

  it("names a custom role in its row and gives its catalogue description", () => {
    const html = renderPage(member, [reviewSpace], [CUSTOM_ROLE]);
    expect(html).toContain("Relecteur");
    expect(html).toContain("Relit les runs de l'équipe.");
  });

  it("draws a guest's custom role without the catalogue it may not read", () => {
    const guest = orgFixture("guest", GUEST_ORG_PERMISSIONS);
    // The catalogue is cached, as if some other page had read it: the guest's page must not use it.
    const html = renderPage(guest, [reviewSpace], [CUSTOM_ROLE]);
    expect(html).toContain("Relecteur");
    expect(html).not.toContain("Relit les runs de l'équipe.");
    expect(html).toContain("Invité");
    expect(html).toContain(i18n.t("settings:orgSettings.roleHint.guest"));
  });
});

describe("« Vos droits dans … »", () => {
  const member = orgFixture("member", MEMBER_ORG_PERMISSIONS);

  it("names a preset role, says what it is and whom to ask, the matrix waiting for its vocabulary", () => {
    const html = renderRights(member, defaultSpace);
    expect(html).toContain("Opérateur");
    expect(html).toContain(i18n.t("settings:roles.presetDesc.operator"));
    expect(html).toContain("Pour obtenir davantage, demandez à un administrateur de l'espace.");
    // The vocabulary is readable and not read yet: the matrix waits, drawing no row of the held set.
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain(i18n.t("settings:permissions.label.agents.run"));
  });

  it("shows the refusal, not a silently thinner modal, when the vocabulary cannot be read", () => {
    const queryClient = seeded(member, [defaultSpace]);
    failed(
      queryClient,
      $api.queryOptions("get", "/api/roles/vocabulary", {
        params: { header: { "X-Org-Id": member.id } },
      }).queryKey,
    );
    const html = renderIn(
      member,
      <SpaceRights
        space={defaultSpace}
        orgRole={member.role}
        orgPermissions={member.permissions}
        catalogueReadable
      />,
      queryClient,
    );
    expect(html).toContain(i18n.t("common:error.generic"));
    expect(html).not.toContain('aria-busy="true"');
    expect(html).not.toContain(i18n.t("settings:permissions.label.agents.run"));
  });

  it("shows the refusal in place of a custom role's description when the catalogue cannot be read", () => {
    const queryClient = seeded(member, [reviewSpace]);
    failed(
      queryClient,
      $api.queryOptions("get", "/api/roles", { params: { header: { "X-Org-Id": member.id } } })
        .queryKey,
    );
    const html = renderIn(
      member,
      <SpaceRights
        space={reviewSpace}
        orgRole={member.role}
        orgPermissions={member.permissions}
        catalogueReadable
      />,
      queryClient,
    );
    expect(html).toContain("Relecteur");
    expect(html).toContain(i18n.t("common:apiError.forbidden"));
  });

  it("names a custom role and gives its catalogue description", () => {
    const html = renderRights(member, reviewSpace, [CUSTOM_ROLE]);
    expect(html).toContain("Relecteur");
    expect(html).toContain("Relit les runs de l'équipe.");
  });

  it("says the personal space's role is the organization's to set, never claims admin", () => {
    const personal = spaceFixture({
      id: "spc_mine",
      name: "Mon espace",
      personal: true,
      visibility: "private",
      role: { preset_role: "builder", name: "builder" },
    });
    const html = renderRights(member, personal);
    expect(html).toContain("Créateur");
    expect(html).toContain(
      "Ce rôle est fixé par l'organisation : demandez à un administrateur de l'organisation.",
    );
    expect(html).not.toContain("demandez à un administrateur de l'espace");
  });

  it("says only that the organization sets a personal space's admin role: there is nothing more to ask", () => {
    const personal = spaceFixture({
      id: "spc_mine",
      name: "Mon espace",
      personal: true,
      visibility: "private",
      role: { preset_role: "admin", name: "admin" },
    });
    const html = renderRights(member, personal);
    expect(html).toContain("Administrateur de l'espace");
    expect(html).toContain("Ce rôle est fixé par l'organisation.");
    expect(html).not.toContain("demandez à un administrateur");
  });

  it("draws a guest's held set without the catalogue or the vocabulary it may not read", () => {
    const custom = { ...reviewSpace, permissions: ["runs:read-all", ...GUEST_ORG_PERMISSIONS] };
    const html = renderRights(orgFixture("guest", GUEST_ORG_PERMISSIONS), custom, [CUSTOM_ROLE]);
    expect(html).toContain("Relecteur");
    expect(html).not.toContain("Relit les runs de l'équipe.");
    // The held set, in the matrix's own words and groups, less the org half the org listing names.
    expect(html).toContain(i18n.t("settings:permissions.resource.runs"));
    expect(html).toContain(i18n.t("settings:permissions.label.runs.read-all"));
    expect(html).not.toContain(i18n.t("settings:permissions.label.spaces.read"));
    expect(html).not.toContain('aria-busy="true"');
  });

  it("says an org owner or admin holds the space's admin role by their organization role", () => {
    // The server resolves `admin` for them in every team space and in their own personal space,
    // whatever row or setting (`resolveSpaceRole`, apps/api/src/lib/space-role.ts).
    const team = spaceFixture({
      id: "spc_team",
      name: "Equipe",
      role: { preset_role: "admin", name: "admin" },
    });
    const personal = spaceFixture({
      id: "spc_mine",
      name: "Mon espace",
      personal: true,
      visibility: "private",
      role: { preset_role: "admin", name: "admin" },
    });
    for (const orgRole of ["owner", "admin"] as const) {
      for (const space of [team, personal]) {
        const html = renderRights(orgFixture(orgRole, MEMBER_ORG_PERMISSIONS), space);
        expect(html).toContain("Administrateur de l'espace");
        expect(html).toContain("Ce rôle vous vient de votre rôle dans l'organisation.");
        expect(html).not.toContain("demandez à un administrateur");
      }
    }
  });

  it("asks nothing more of a space administrator", () => {
    const admin = spaceFixture({
      id: "spc_admin",
      name: "Equipe",
      role: { preset_role: "admin", name: "admin" },
    });
    const html = renderRights(member, admin);
    expect(html).toContain("Administrateur de l'espace");
    expect(html).not.toContain("Pour obtenir davantage");
  });

  it("lists the whole vocabulary when it is readable, marking what the role does not hold", () => {
    const html = renderRights(
      member,
      defaultSpace,
      [CUSTOM_ROLE],
      [
        {
          resource: "agents",
          permissions: ["read", "run", "write"].map((action) => ({
            permission: `agents:${action}`,
            action,
            api_key_grantable: true,
            requires_one_of: [],
          })),
        },
      ],
    );
    expect(html).toContain(i18n.t("settings:permissions.label.agents.run"));
    // Held (agents:read, agents:run) and not held (agents:write) both have a row.
    expect(html).toContain(i18n.t("settings:permissions.label.agents.write"));
    expect(markOf(html, i18n.t("settings:permissions.label.agents.run"))).toBe(
      i18n.t("settings:roles.matrixGranted"),
    );
    expect(markOf(html, i18n.t("settings:permissions.label.agents.write"))).toBe(
      i18n.t("settings:roles.matrixNotGranted"),
    );
  });
});
