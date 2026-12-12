// SPDX-License-Identifier: Apache-2.0

/**
 * The Organization table, under `/o/:org`: every address of an organization outside a space — the
 * catalogue and a package's sheet, the organization's settings, « Moi ici », the steps of its
 * onboarding, and an address of it that does not exist. It mounts the Organization shell once, as
 * its layout. Access: `./access/organization.ts` (the onboarding's steps are open to the member
 * the organization was just made for, and declared nowhere else).
 */

import { Suspense, type ReactNode } from "react";
import { Outlet, Route } from "react-router-dom";
import { NotFoundPage } from "../components/route-gate";
import { ONBOARDING_STEPS, type OnboardingStep } from "../lib/addresses";
import { lazyPage } from "../lib/lazy-chunk";
import { ORGANIZATION_ROUTES } from "./access/organization";
import { layoutRoute, pageRoute, SHELL_ROUTE_ID } from "./page-route";
import { PackageSheetAddressSkeleton } from "../components/package-sheet/sheet-header";
import {
  ModelsPageSkeleton,
  AppsPageSkeleton,
  MyAccessSkeleton,
  CataloguePageSkeleton,
  HeadingFormSkeleton,
  OrganizationShellSkeleton,
  SettingsSkeleton,
  SettingsTableSkeleton,
} from "../components/loading-skeletons";

const OrganizationShell = lazyPage(
  () => import("../shells/organization-shell"),
  "OrganizationShell",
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
const OrgSettingsBillingPage = lazyPage(
  () => import("../pages/org-settings/billing"),
  "OrgSettingsBillingPage",
);
const OrgSettingsMyAccessPage = lazyPage(
  () => import("../pages/org-settings/my-access"),
  "OrgSettingsMyAccessPage",
);
const MeAppsPage = lazyPage(() => import("../pages/me/apps"), "MeAppsPage");
const MeModelsPage = lazyPage(() => import("../pages/me/models"), "MeModelsPage");
const OnboardingPlanStep = lazyPage(
  () => import("../pages/onboarding/plan-step"),
  "OnboardingPlanStep",
);
const OnboardingModelStep = lazyPage(
  () => import("../pages/onboarding/model-step"),
  "OnboardingModelStep",
);
const OnboardingMembersStep = lazyPage(
  () => import("../pages/onboarding/members-step"),
  "OnboardingMembersStep",
);
const OnboardingDoneStep = lazyPage(
  () => import("../pages/onboarding/done-step"),
  "OnboardingDoneStep",
);

/** The steps that configure the organization just created: keyed by the grammar's `ONBOARDING_STEPS`. */
const ONBOARDING: Record<OnboardingStep, ReactNode> = {
  plan: <OnboardingPlanStep />,
  model: <OnboardingModelStep />,
  members: <OnboardingMembersStep />,
  done: <OnboardingDoneStep />,
};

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
  "/o/:org/settings/billing": { page: <OrgSettingsBillingPage />, skeleton: fields },
};

const ME: Record<MePath, Entry> = {
  "/o/:org/me/access": { page: <OrgSettingsMyAccessPage />, skeleton: <MyAccessSkeleton /> },
  "/o/:org/me/apps": { page: <MeAppsPage />, skeleton: <AppsPageSkeleton /> },
  "/o/:org/me/models": {
    page: <MeModelsPage />,
    skeleton: <ModelsPageSkeleton withDefault={false} />,
  },
};

const catalogueSkeleton = <CataloguePageSkeleton />;
// Its type (tabs, actions) once the library gives it.
const sheetSkeleton = <PackageSheetAddressSkeleton />;

const entries = <P extends SettingsPath | MePath>(table: Record<P, Entry>) =>
  (Object.keys(table) as P[]).map((path) =>
    pageRoute(path, table[path].page, table[path].skeleton),
  );

/** The table; render inside the organization scope gate (`/o/:org`). */
export const organizationRoutes = (
  <Route
    id={SHELL_ROUTE_ID.organization}
    element={
      <Suspense fallback={<OrganizationShellSkeleton />}>
        <OrganizationShell />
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
    {ONBOARDING_STEPS.map((step) => (
      <Route
        key={step}
        path={`/o/:org/onboarding/${step}`}
        element={<Suspense fallback={<HeadingFormSkeleton />}>{ONBOARDING[step]}</Suspense>}
      />
    ))}
    {/* Any other address of an organization the reader opens: said inside the shell. */}
    <Route path="/o/:org/*" element={<NotFoundPage />} />
  </Route>
);
