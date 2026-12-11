// SPDX-License-Identifier: Apache-2.0

/**
 * The Work frame's route table: the chat and the Studio (`/o/:org/s/:space`), its space settings in
 * a secondary rail inside the page. Access: `./access/work.ts`.
 */

import { Suspense, type ReactNode } from "react";
import { Navigate, Route } from "react-router-dom";
import type { PackageType } from "@appstrate/core/validation";
import { NotFoundPage, SpaceScopeGate } from "../components/route-gate";
import { PackageReadSpace } from "../components/package-read-space";
import {
  ChatConversationSkeleton,
  ChatPanelSkeleton,
  DashboardSkeleton,
  FileReaderSkeleton,
  FormPageSkeleton,
  ListPageSkeleton,
  NotificationDetailSkeleton,
  PackageDetailSkeleton,
  RunDetailSkeleton,
  ScheduleDetailSkeleton,
  SettingsSkeleton,
  SettingsTableSkeleton,
  SpaceSettingsSkeleton,
} from "../components/loading-skeletons";
import { lazyPage } from "../lib/lazy-chunk";
import { PackageIndexPage } from "../pages/package-index";
import { DashboardRoute } from "../pages/home-page";
import { CHAT_ROUTES, STUDIO_ROOT, STUDIO_ROUTES } from "./access/work";
import { layoutRoute, pageRoute } from "./page-route";

// Module pages are lazy-loaded so a disabled module's bundle is never fetched (zero-footprint):
// `RouteGate` renders its unavailable state when the `feature` is off.
const WebhooksPage = lazyPage(
  () => import("../modules/webhooks/pages/webhooks-page"),
  "WebhooksPage",
);
const WebhookDetailPage = lazyPage(
  () => import("../modules/webhooks/pages/webhook-detail-page"),
  "WebhookDetailPage",
);
const ChatModulePage = lazyPage(() => import("../modules/chat/chat-page"), "ChatModulePage");

const UnifiedPackageDetailPage = lazyPage(
  () => import("../pages/unified-package-detail"),
  "UnifiedPackageDetailPage",
);
const IntegrationFromMcpUrlPage = lazyPage(
  () => import("../pages/integration-from-mcp-url"),
  "IntegrationFromMcpUrlPage",
);
const RunDetailPage = lazyPage(() => import("../pages/run-detail"), "RunDetailPage");
const RunsPage = lazyPage(() => import("../pages/runs-page"), "RunsPage");
const FilesPage = lazyPage(() => import("../pages/files"), "FilesPage");
const FileReaderPage = lazyPage(() => import("../pages/file-reader"), "FileReaderPage");
const SchedulesListPage = lazyPage(() => import("../pages/schedules-list"), "SchedulesListPage");
const ScheduleDetailPage = lazyPage(() => import("../pages/schedule-detail"), "ScheduleDetailPage");
const NotificationDetailPage = lazyPage(
  () => import("../pages/notification-detail"),
  "NotificationDetailPage",
);
const IntegrationsPage = lazyPage(() => import("../pages/integrations-page"), "IntegrationsPage");
const IntegrationDetailPage = lazyPage(
  () => import("../pages/integration-detail"),
  "IntegrationDetailPage",
);
const EndUsersPage = lazyPage(() => import("../pages/end-users-page"), "EndUsersPage");
const ApiKeysPage = lazyPage(() => import("../pages/api-keys-page"), "ApiKeysPage");
const WorkspaceSettingsGeneralPage = lazyPage(
  () => import("../pages/workspace-settings/general"),
  "WorkspaceSettingsGeneralPage",
);
const WorkspaceSettingsMembersPage = lazyPage(
  () => import("../pages/workspace-settings/members"),
  "WorkspaceSettingsMembersPage",
);
const WorkspaceSettingsAuthPage = lazyPage(
  () => import("../pages/workspace-settings/auth"),
  "WorkspaceSettingsAuthPage",
);
const WorkspaceSettingsOAuthPage = lazyPage(
  () => import("../pages/workspace-settings/oauth"),
  "WorkspaceSettingsOAuthPage",
);
const SpaceSettingsLayout = lazyPage(
  () => import("../frames/space-settings-layout"),
  "SpaceSettingsLayout",
);
const SettingsIndexRedirect = lazyPage(
  () => import("../pages/settings/layout"),
  "SettingsIndexRedirect",
);

type StudioPath = keyof typeof STUDIO_ROUTES;
type SpaceSettingsPath = Extract<StudioPath, `${typeof STUDIO_ROOT}/settings/${string}`>;
type StudioPagePath = Exclude<StudioPath, SpaceSettingsPath | `${typeof STUDIO_ROOT}/settings`>;

const detail = (type: PackageType) => <PackageDetailSkeleton type={type} />;

/** The collection pages' skeletons: the same bar and rows their page draws for data. */
const list = {
  agents: <ListPageSkeleton list="agent" titleKey="common:nav.agents" deeds={2} inSpace views />,
  skills: (
    <ListPageSkeleton
      list="skill"
      titleKey="settings:packages.type.skills"
      deeds={2}
      inSpace
      views
    />
  ),
  integrations: (
    <ListPageSkeleton
      list="integrations"
      titleKey="settings:integrations.title"
      deeds={2}
      inSpace
      views
    />
  ),
  schedules: <ListPageSkeleton titleKey="common:nav.schedules" deeds={1} inSpace />,
  runs: <ListPageSkeleton titleKey="agents:runs.title" deeds={1} inSpace={false} />,
  files: <ListPageSkeleton list="documents" titleKey="common:nav.files" deeds={0} views />,
};

const STUDIO: Record<StudioPagePath, { page: ReactNode; skeleton: ReactNode }> = {
  "/o/:org/s/:space/dashboard": { page: <DashboardRoute />, skeleton: <DashboardSkeleton /> },
  "/o/:org/s/:space/agents": { page: <PackageIndexPage type="agent" />, skeleton: list.agents },
  "/o/:org/s/:space/agents/:scope/:name": {
    page: (
      <PackageReadSpace type="agent" pending={detail("agent")}>
        <UnifiedPackageDetailPage type="agent" />
      </PackageReadSpace>
    ),
    skeleton: detail("agent"),
  },
  "/o/:org/s/:space/agents/:scope/:name/:version": {
    page: (
      <PackageReadSpace type="agent" pending={detail("agent")}>
        <UnifiedPackageDetailPage type="agent" />
      </PackageReadSpace>
    ),
    skeleton: detail("agent"),
  },
  "/o/:org/s/:space/agents/:scope/:name/runs/:runId": {
    page: <RunDetailPage />,
    skeleton: <RunDetailSkeleton />,
  },
  "/o/:org/s/:space/runs": { page: <RunsPage />, skeleton: list.runs },
  "/o/:org/s/:space/files": { page: <FilesPage />, skeleton: list.files },
  "/o/:org/s/:space/files/:fileId": { page: <FileReaderPage />, skeleton: <FileReaderSkeleton /> },
  "/o/:org/s/:space/schedules": { page: <SchedulesListPage />, skeleton: list.schedules },
  "/o/:org/s/:space/schedules/:id": {
    page: <ScheduleDetailPage />,
    skeleton: <ScheduleDetailSkeleton />,
  },
  "/o/:org/s/:space/notifications/:id": {
    page: <NotificationDetailPage />,
    skeleton: <NotificationDetailSkeleton />,
  },
  "/o/:org/s/:space/skills": { page: <PackageIndexPage type="skill" />, skeleton: list.skills },
  "/o/:org/s/:space/skills/:scope/:name": {
    page: (
      <PackageReadSpace type="skill" pending={detail("skill")}>
        <UnifiedPackageDetailPage type="skill" />
      </PackageReadSpace>
    ),
    skeleton: detail("skill"),
  },
  "/o/:org/s/:space/skills/:scope/:name/:version": {
    page: (
      <PackageReadSpace type="skill" pending={detail("skill")}>
        <UnifiedPackageDetailPage type="skill" />
      </PackageReadSpace>
    ),
    skeleton: detail("skill"),
  },
  "/o/:org/s/:space/integrations": { page: <IntegrationsPage />, skeleton: list.integrations },
  "/o/:org/s/:space/integrations/new/mcp": {
    page: <IntegrationFromMcpUrlPage />,
    skeleton: <FormPageSkeleton />,
  },
  "/o/:org/s/:space/integrations/:scope/:name": {
    page: (
      <PackageReadSpace type="integration" pending={detail("integration")}>
        <IntegrationDetailPage />
      </PackageReadSpace>
    ),
    skeleton: detail("integration"),
  },
};

const inRail = (page: ReactNode) => <SpaceSettingsSkeleton>{page}</SpaceSettingsSkeleton>;
const fields = <SettingsSkeleton />;

const SPACE_SETTINGS: Record<SpaceSettingsPath, { page: ReactNode; skeleton: ReactNode }> = {
  "/o/:org/s/:space/settings/general": { page: <WorkspaceSettingsGeneralPage />, skeleton: fields },
  "/o/:org/s/:space/settings/members": {
    page: <WorkspaceSettingsMembersPage />,
    skeleton: <SettingsTableSkeleton toolbar intro="hint" />,
  },
  "/o/:org/s/:space/settings/api-keys": {
    page: <ApiKeysPage />,
    skeleton: <SettingsTableSkeleton toolbar />,
  },
  "/o/:org/s/:space/settings/end-users": {
    page: <EndUsersPage />,
    skeleton: <SettingsTableSkeleton toolbar columns />,
  },
  "/o/:org/s/:space/settings/end-users/sso": {
    page: <WorkspaceSettingsOAuthPage />,
    skeleton: fields,
  },
  "/o/:org/s/:space/settings/end-users/sign-in-methods": {
    page: <WorkspaceSettingsAuthPage />,
    skeleton: fields,
  },
  "/o/:org/s/:space/settings/webhooks": {
    page: <WebhooksPage />,
    skeleton: <SettingsTableSkeleton />,
  },
  "/o/:org/s/:space/settings/webhooks/:id": { page: <WebhookDetailPage />, skeleton: fields },
};

const CHAT: Record<keyof typeof CHAT_ROUTES, ReactNode> = {
  "/o/:org/chat": <ChatPanelSkeleton />,
  "/o/:org/chat/:conversationId": <ChatConversationSkeleton />,
};

/** The frame's routes; render inside the Work frame, itself inside the organization scope gate. */
export const workRoutes = (
  <>
    {(Object.keys(CHAT) as (keyof typeof CHAT_ROUTES)[]).map((path) =>
      pageRoute(path, <ChatModulePage />, CHAT[path]),
    )}
    <Route path={STUDIO_ROOT} element={<SpaceScopeGate pending={<DashboardSkeleton />} />}>
      {/* The bare scope opens its dashboard. */}
      <Route index element={<Navigate to="dashboard" replace />} />
      {(Object.keys(STUDIO) as StudioPagePath[]).map((path) =>
        pageRoute(path, STUDIO[path].page, STUDIO[path].skeleton),
      )}
      {layoutRoute(
        "/o/:org/s/:space/settings",
        <Suspense fallback={inRail(fields)}>
          <SpaceSettingsLayout />
        </Suspense>,
        inRail(fields),
        <Suspense fallback={fields}>
          <SettingsIndexRedirect scope="workspace" />
        </Suspense>,
        (Object.keys(SPACE_SETTINGS) as SpaceSettingsPath[]).map((path) =>
          pageRoute(path, SPACE_SETTINGS[path].page, SPACE_SETTINGS[path].skeleton),
        ),
      )}
      {/* An unknown page of a space the reader opens: said inside the frame, the sidebar kept. */}
      <Route path={`${STUDIO_ROOT}/*`} element={<NotFoundPage />} />
    </Route>
  </>
);
