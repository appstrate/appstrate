// SPDX-License-Identifier: Apache-2.0

/**
 * The Organization frame's route table, under `/o/:org`: the catalogue, the organization's
 * settings, « Moi ici ». Access: `./access/organization.ts`.
 */

import { Suspense, type ReactNode } from "react";
import { Outlet, Route } from "react-router-dom";
import { NotFoundPage } from "../components/route-gate";
import { lazyPage } from "../lib/lazy-chunk";
import { ORGANIZATION_ROUTES } from "./access/organization";
import { layoutRoute, pageRoute } from "./page-route";
import { PackageSheetSkeleton } from "../components/package-sheet/sheet-header";
import {
  ModelsPageSkeleton,
  MyAccessSkeleton,
  OrganizationFrameSkeleton,
  SettingsSkeleton,
  SettingsTableSkeleton,
} from "../components/loading-skeletons";

const OrganizationFrame = lazyPage(
  () => import("../frames/organization-frame"),
  "OrganizationFrame",
);
const SettingsIndexRedirect = lazyPage(
  () => import("../pages/settings/layout"),
  "SettingsIndexRedirect",
);
const PackageSheetPage = lazyPage(() => import("../pages/package-sheet"), "PackageSheetPage");
const CataloguePage = lazyPage(() => import("../pages/catalogue"), "CataloguePage");
const CatalogueIndexRedirect = lazyPage(
  () => import("../pages/catalogue"),
  "CatalogueIndexRedirect",
);
const OrgSettingsGeneralPage = lazyPage(
  () => import("../pages/org-settings/general"),
  "OrgSettingsGeneralPage",
);
const OrgSettingsMembersPage = lazyPage(
  () => import("../pages/org-settings/members"),
  "OrgSettingsMembersPage",
);
const OrgSettingsRolesPage = lazyPage(
  () => import("../pages/org-settings/roles"),
  "OrgSettingsRolesPage",
);
const OrgSettingsSpacesPage = lazyPage(
  () => import("../pages/org-settings/spaces"),
  "OrgSettingsSpacesPage",
);
const OrgSettingsModelsPage = lazyPage(
  () => import("../pages/org-settings/models"),
  "OrgSettingsModelsPage",
);
const OrgSettingsProxiesPage = lazyPage(
  () => import("../pages/org-settings/proxies"),
  "OrgSettingsProxiesPage",
);
const OrgSettingsOAuthPage = lazyPage(
  () => import("../pages/org-settings/oauth"),
  "OrgSettingsOAuthPage",
);
const OrgSettingsAccessGrantsPage = lazyPage(
  () => import("../pages/org-settings/access-grants"),
  "OrgSettingsAccessGrantsPage",
);
const OrgSettingsBillingPage = lazyPage(
  () => import("../pages/org-settings/billing"),
  "OrgSettingsBillingPage",
);
const OrgSettingsMyAccessPage = lazyPage(
  () => import("../pages/org-settings/my-access"),
  "OrgSettingsMyAccessPage",
);
const PreferencesConnectionsPage = lazyPage(
  () => import("../pages/preferences/connections"),
  "PreferencesConnectionsPage",
);
const PreferencesMcpAccessPage = lazyPage(
  () => import("../pages/preferences/mcp-access"),
  "PreferencesMcpAccessPage",
);
const PreferencesModelsPage = lazyPage(
  () => import("../pages/preferences/models"),
  "PreferencesModelsPage",
);

type Entry = { page: ReactNode; skeleton: ReactNode };
type SettingsPath = Extract<keyof typeof ORGANIZATION_ROUTES, `/o/:org/settings/${string}`>;
type MePath = Extract<keyof typeof ORGANIZATION_ROUTES, `/o/:org/me/${string}`>;

const fields: ReactNode = <SettingsSkeleton />;

const SETTINGS: Record<SettingsPath, Entry> = {
  "/o/:org/settings/general": { page: <OrgSettingsGeneralPage />, skeleton: fields },
  "/o/:org/settings/members": {
    page: <OrgSettingsMembersPage />,
    skeleton: <SettingsTableSkeleton toolbar />,
  },
  "/o/:org/settings/roles": { page: <OrgSettingsRolesPage />, skeleton: fields },
  "/o/:org/settings/spaces": {
    page: <OrgSettingsSpacesPage />,
    skeleton: <SettingsTableSkeleton />,
  },
  "/o/:org/settings/models": { page: <OrgSettingsModelsPage />, skeleton: <ModelsPageSkeleton /> },
  "/o/:org/settings/proxies": {
    page: <OrgSettingsProxiesPage />,
    skeleton: <SettingsTableSkeleton />,
  },
  "/o/:org/settings/oauth": { page: <OrgSettingsOAuthPage />, skeleton: fields },
  "/o/:org/settings/access-grants": {
    page: <OrgSettingsAccessGrantsPage />,
    skeleton: <SettingsTableSkeleton intro="hint" groups={2} />,
  },
  "/o/:org/settings/billing": { page: <OrgSettingsBillingPage />, skeleton: fields },
};

const ME: Record<MePath, Entry> = {
  "/o/:org/me/access": { page: <OrgSettingsMyAccessPage />, skeleton: <MyAccessSkeleton /> },
  "/o/:org/me/connections": { page: <PreferencesConnectionsPage />, skeleton: fields },
  "/o/:org/me/mcp-access": { page: <PreferencesMcpAccessPage />, skeleton: fields },
  "/o/:org/me/models": {
    page: <PreferencesModelsPage />,
    skeleton: <ModelsPageSkeleton withDefault={false} />,
  },
};

const catalogueSkeleton = <OrganizationFrameSkeleton list />;
// Drawn in the frame's pane, like the sheet: its type, and so its tab count, is not known yet.
const sheetSkeleton = <PackageSheetSkeleton />;

const entries = <P extends SettingsPath | MePath>(table: Record<P, Entry>) =>
  (Object.keys(table) as P[]).map((path) =>
    pageRoute(path, table[path].page, table[path].skeleton),
  );

/** The frame's routes; render inside the organization scope gate (`/o/:org`). */
export const organizationRoutes = (
  <Route
    element={
      <Suspense fallback={<OrganizationFrameSkeleton />}>
        <OrganizationFrame />
      </Suspense>
    }
  >
    {pageRoute("/o/:org/catalogue", <CatalogueIndexRedirect />, catalogueSkeleton)}
    {pageRoute("/o/:org/catalogue/:type", <CataloguePage />, catalogueSkeleton)}
    {pageRoute("/o/:org/packages/:scope/:name", <PackageSheetPage />, sheetSkeleton)}
    {pageRoute(
      "/o/:org/packages/:scope/:name/versions/:version",
      <PackageSheetPage />,
      sheetSkeleton,
    )}
    {layoutRoute(
      "/o/:org/settings",
      <Outlet />,
      fields,
      <Suspense fallback={fields}>
        <SettingsIndexRedirect scope="organization" />
      </Suspense>,
      entries(SETTINGS),
    )}
    {layoutRoute(
      "/o/:org/me",
      <Outlet />,
      fields,
      <Suspense fallback={fields}>
        <SettingsIndexRedirect scope="me" />
      </Suspense>,
      entries(ME),
    )}
    {/* Any other address of an organization the reader opens: said inside the frame. */}
    <Route path="/o/:org/*" element={<NotFoundPage />} />
  </Route>
);
