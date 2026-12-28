// SPDX-License-Identifier: Apache-2.0

/**
 * The Work table, under `/o/:org/s/:space`: the chat and the Studio, its space settings pages, and
 * an unknown page of a space. It mounts the Work shell once, as its layout. Access:
 * `./access/work.ts`.
 *
 * One address outside a space is the table's too: the organization's bare address (`/o/:org`),
 * which is no page but a redirect to the organization's home in a space, a Work address. It sits
 * here so that switching organization from the sidebar's switcher keeps the shell, and the
 * switcher's open panel, mounted (`switchOrg` navigates to it).
 */

import { Suspense } from "react";
import { Route } from "react-router";
import { NotFoundPage, SpaceScopeGate } from "../components/route-gate";
import { PackageReadSpace } from "../components/package-read-space";
import {
  AssistantSkeleton,
  ChatConversationSkeleton,
  ChatPanelSkeleton,
  DashboardSkeleton,
  FileReaderSkeleton,
  FormPageSkeleton,
  ListPageSkeleton,
  NotificationDetailSkeleton,
  PackageDetailSkeleton,
  RunConversationSkeleton,
  RunDetailSkeleton,
  ScheduleDetailSkeleton,
  SettingsPageSkeleton,
  SettingsSkeleton,
  SettingsTableSkeleton,
  WorkScopeSkeleton,
} from "../components/loading-skeletons";
import { lazyPage } from "../lib/lazy-chunk";
import { PackageIndexPage } from "../pages/package-index";
import { WorkShell } from "../shells/work-shell";
import { DashboardRoute, OrgHomeRedirect } from "../pages/home-page";
import { CHAT_ROUTES, STUDIO_ROOT, STUDIO_ROUTES } from "./access/work";
import { layoutRoute, pageRoutes, SHELL_ROUTE_ID, type PageEntry } from "./page-route";
import { ScopeDashboardRedirect } from "./scope-dashboard-redirect";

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
const AssistantPage = lazyPage(() => import("../modules/chat/assistant-page"), "AssistantPage");
const ChatModulePage = lazyPage(() => import("../modules/chat/chat-page"), "ChatModulePage");

const AgentDetailPage = lazyPage(() => import("../pages/agent-detail"), "AgentDetailPage");
const IntegrationFromMcpUrlPage = lazyPage(
  () => import("../pages/integration-from-mcp-url"),
  "IntegrationFromMcpUrlPage",
);
const RunDetailPage = lazyPage(() => import("../pages/run-detail"), "RunDetailPage");
const RunsPage = lazyPage(() => import("../pages/runs-page"), "RunsPage");
const RunConversationPage = lazyPage(
  () => import("../pages/run-conversation"),
  "RunConversationPage",
);
const FilesPage = lazyPage(() => import("../pages/files"), "FilesPage");
const FileReaderPage = lazyPage(() => import("../pages/file-reader"), "FileReaderPage");
const SchedulesListPage = lazyPage(() => import("../pages/schedules-list"), "SchedulesListPage");
const ScheduleDetailPage = lazyPage(() => import("../pages/schedule-detail"), "ScheduleDetailPage");
const NotificationDetailPage = lazyPage(
  () => import("../pages/notification-detail"),
  "NotificationDetailPage",
);
const SkillDetailPage = lazyPage(() => import("../pages/skill-detail"), "SkillDetailPage");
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
  () => import("../pages/settings/space-layout"),
  "SpaceSettingsLayout",
);
const SpaceSettingsIndexRedirect = lazyPage(
  () => import("../pages/settings/space-layout"),
  "SpaceSettingsIndexRedirect",
);

type StudioPath = keyof typeof STUDIO_ROUTES;
type SpaceSettingsPath = Extract<StudioPath, `${typeof STUDIO_ROOT}/settings/${string}`>;
type StudioPagePath = Exclude<StudioPath, SpaceSettingsPath | `${typeof STUDIO_ROOT}/settings`>;

const detail = (type: "agent" | "skill" | "integration") => <PackageDetailSkeleton type={type} />;

/** The collection pages' skeletons: the same bar and rows their page draws for data. */
const list = {
  agents: <ListPageSkeleton list="agent" titleKey="common:nav.agents" deeds={2} views />,
  skills: (
    <ListPageSkeleton list="skill" titleKey="settings:packages.type.skills" deeds={2} views />
  ),
  integrations: (
    <ListPageSkeleton list="integrations" titleKey="settings:integrations.title" deeds={2} views />
  ),
  schedules: <ListPageSkeleton titleKey="common:nav.schedules" deeds={1} />,
  runs: <ListPageSkeleton titleKey="agents:runs.title" deeds={1} runs />,
  files: <ListPageSkeleton list="documents" titleKey="common:nav.files" deeds={0} views />,
};

const STUDIO: Record<StudioPagePath, PageEntry> = {
  "/o/:org/s/:space/dashboard": { page: <DashboardRoute />, skeleton: <DashboardSkeleton /> },
  "/o/:org/s/:space/agents": { page: <PackageIndexPage type="agent" />, skeleton: list.agents },
  "/o/:org/s/:space/agents/:scope/:name": {
    page: (
      <PackageReadSpace pending={detail("agent")}>
        <AgentDetailPage />
      </PackageReadSpace>
    ),
    skeleton: detail("agent"),
  },
  "/o/:org/s/:space/agents/:scope/:name/runs/:runId": {
    page: <RunDetailPage />,
    skeleton: <RunDetailSkeleton />,
  },
  "/o/:org/s/:space/runs": { page: <RunsPage />, skeleton: list.runs },
  "/o/:org/s/:space/runs/conversations/:conversationId": {
    page: <RunConversationPage />,
    skeleton: <RunConversationSkeleton />,
  },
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
      <PackageReadSpace pending={detail("skill")}>
        <SkillDetailPage />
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
      <PackageReadSpace pending={detail("integration")}>
        <IntegrationDetailPage />
      </PackageReadSpace>
    ),
    skeleton: detail("integration"),
  },
};

const fields = <SettingsSkeleton />;

const SPACE_SETTINGS: Record<SpaceSettingsPath, PageEntry> = {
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

const CHAT: Record<keyof typeof CHAT_ROUTES, PageEntry> = {
  "/o/:org/s/:space/chat": { page: <ChatModulePage />, skeleton: <ChatPanelSkeleton /> },
  "/o/:org/s/:space/chat/:conversationId": {
    page: <ChatModulePage />,
    skeleton: <ChatConversationSkeleton />,
  },
  "/o/:org/s/:space/assistant": { page: <AssistantPage />, skeleton: <AssistantSkeleton /> },
};

/** The table; render inside the organization scope gate (`/o/:org`). */
export const workRoutes = (
  <Route id={SHELL_ROUTE_ID.work} element={<WorkShell />}>
    {/* The organization's bare address picks its home inside this shell: switching organization
        from the sidebar's switcher keeps the shell, and the switcher's panel, mounted. */}
    <Route index element={<OrgHomeRedirect />} />
    <Route path={STUDIO_ROOT} element={<SpaceScopeGate pending={<WorkScopeSkeleton />} />}>
      {/* The bare scope opens its dashboard. */}
      <Route index element={<ScopeDashboardRedirect />} />
      {pageRoutes(CHAT)}
      {pageRoutes(STUDIO)}
      {layoutRoute(
        "/o/:org/s/:space/settings",
        <Suspense fallback={<SettingsPageSkeleton />}>
          <SpaceSettingsLayout />
        </Suspense>,
        <SettingsPageSkeleton />,
        <Suspense fallback={fields}>
          <SpaceSettingsIndexRedirect />
        </Suspense>,
        pageRoutes(SPACE_SETTINGS),
        // A space's index is no list: its entries are the pane's row of tabs.
        { traits: { settingsScope: "workspace" } },
      )}
      {/* An unknown page of a space the reader opens: said inside the shell, the sidebar kept. */}
      <Route path={`${STUDIO_ROOT}/*`} element={<NotFoundPage />} />
    </Route>
  </Route>
);
