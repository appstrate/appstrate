// SPDX-License-Identifier: Apache-2.0

/**
 * The integrations the assistant is given, one list for the chat, its schedules and its launches:
 * what it gets of each, and what stands in the way with the page that settles it. Read and changed
 * in the reader's personal space, on its agent's ordinary pages.
 */

import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { packageSightPermissions } from "@appstrate/core/permissions";
import type { AgentIntegrationEntry } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { Card } from "@appstrate/ui/components/card";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { components } from "../../api/schema";
import {
  connectionStatus,
  requiredNoneLabel,
  unboundLabel,
} from "../../components/integration-connect/integration-run-readiness";
import { RequiredBadge } from "../../components/integration-detail/required-badge";
import { AssistantRowsSkeleton } from "../../components/loading-skeletons";
import { PackageIcon } from "../../components/package-icon";
import { ErrorState } from "../../components/page-states";
import { RetryAlert } from "../../components/retry-alert";
import { SettingsGroup } from "../../components/settings/setting-row";
import { SkeletonLine } from "../../components/skeleton-line";
import type { Assistant } from "../../hooks/use-assistant";
import { useCanReach } from "../../hooks/use-can-reach";
import {
  useAgentConnectionReadiness,
  useIntegrationDetail,
  useIntegrationsById,
  type IntegrationDetailWire,
  type IntegrationSummaryWire,
} from "../../hooks/use-integrations";
import { packageDetailQueryOptions } from "../../hooks/use-packages";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useCurrentOrgId, useSheetPath, useStudioPath } from "../../hooks/use-scope";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";
import { API_ACCESS_LABEL_KEYS, apiAccessLevel } from "../../lib/api-access";
import { isUsableToolStatus } from "../../lib/integration-tool-policy";
import { connectActionHref } from "../../lib/launch-warnings";
import { refusalMessage } from "../../lib/mutation-error";
import {
  integrationConfigurationHref,
  SECTION_PARAM,
  sectionHref,
} from "../../lib/settings-section-href";
import { NoRow, Row } from "./assistant-row";

type Readiness = components["schemas"]["AgentConnectionReadiness"]["integrations"][number];

export function AssistantIntegrations({ assistant }: { assistant: Assistant }) {
  const grants = useRowSpaceGrants();
  const seen = packageSightPermissions("agent").some((p) => grants(assistant.spaceId, p));
  return seen && <IntegrationsSection assistant={assistant} />;
}

function IntegrationsSection({ assistant: { id, spaceId } }: { assistant: Assistant }) {
  const { t } = useTranslation("chat");
  const orgId = useCurrentOrgId();
  const canReach = useCanReach();
  const sheet = useSheetPath()(id);
  const { data: agent, error } = useQuery(
    packageDetailQueryOptions("agent", { orgId, spaceId }, id),
  );
  const given = agent?.dependencies.integrations;
  const entries = given?.filter((entry) => entry.id !== PLATFORM_INTEGRATION_ID);
  // Accepting what the assistant proposes takes the right to run it.
  const accepts = useRowSpaceGrants()(spaceId, "agents:run");
  return (
    <SettingsGroup
      as="h2"
      title={t("assistant.integrations")}
      description={
        <>
          {t("assistant.integrationsHint")}
          {accepts && given && proposesSettings(given) && ` ${t("assistant.integrationsAsk")}`}
          {accepts && !given && !error && <SkeletonLine className="w-3/4" />}
        </>
      }
      aside={
        !agent && !error ? (
          <Skeleton className="ml-auto h-8 w-40 max-sm:h-10" />
        ) : agent?.home_writable && canReach(sheet) ? (
          <Button
            size="sm"
            variant="outline"
            className="ml-auto max-sm:h-10"
            render={<Link to={sectionHref(sheet, "definition", SECTION_PARAM, "integrations")} />}
          >
            {t("assistant.integrationsEdit")}
          </Button>
        ) : null
      }
      className="mb-10"
    >
      <Card>
        {entries ? (
          <IntegrationRows entries={entries} assistantId={id} spaceId={spaceId} />
        ) : error ? (
          <ErrorState error={error} compact />
        ) : (
          <AssistantRowsSkeleton icon />
        )}
      </Card>
    </SettingsGroup>
  );
}

function IntegrationRows({
  entries,
  assistantId,
  spaceId,
}: {
  entries: readonly AgentIntegrationEntry[];
  assistantId: string;
  spaceId: string;
}) {
  const { t } = useTranslation("chat");
  const list = useIntegrationsById(
    entries.map(({ id }) => id),
    spaceId,
  );
  const readiness = useAgentConnectionReadiness(
    entries.length > 0 ? assistantId : undefined,
    undefined,
    undefined,
    spaceId,
  );
  if (entries.length === 0) return <NoRow>{t("assistant.integrationsEmpty")}</NoRow>;
  if (list.error) return <ErrorState error={list.error} compact />;
  // Once it failed, trying again leaves the rows in place.
  if (list.isLoading || list.isPlaceholderData || (readiness.isLoading && !readiness.isFetched)) {
    return <AssistantRowsSkeleton icon />;
  }
  const noSandbox = readiness.data?.errors.find(({ code }) => code === "sandbox_backend_missing");
  return (
    <>
      <ul className="divide-border divide-y">
        {entries.map((entry) => (
          <IntegrationRow
            key={entry.id}
            entry={entry}
            // `null`: the space does not hold it; `undefined`: its list is not the reader's to read.
            row={list.data && (list.data.find(({ id }) => id === entry.id) ?? null)}
            readiness={readiness.data?.integrations.find(
              (item) => item.integration_package_id === entry.id,
            )}
            assistantId={assistantId}
            spaceId={spaceId}
          />
        ))}
      </ul>
      {noSandbox && (
        <p className="text-warning border-t px-4 py-3 text-xs">{refusalMessage(noSandbox)}</p>
      )}
      {readiness.isFetched && !readiness.isSuccess && (
        <div className="border-t p-4">
          <RetryAlert
            message={t("assistant.integrationsStateUnreadable")}
            onRetry={() => void readiness.refetch()}
          />
        </div>
      )}
    </>
  );
}

function IntegrationRow({
  entry,
  row,
  readiness,
  assistantId,
  spaceId,
}: {
  entry: AgentIntegrationEntry;
  row: IntegrationSummaryWire | null | undefined;
  readiness: Readiness | undefined;
  assistantId: string;
  spaceId: string;
}) {
  const { t } = useTranslation(["chat", "agents", "common"]);
  const page = usePackagePagePath()("integration", entry.id, spaceId) ?? undefined;
  const studio = useStudioPath();
  const canReach = useCanReach();
  const grants = useRowSpaceGrants();
  const connections = connectActionHref({
    target: { kind: "run" },
    viewerId: undefined,
    agentPackageId: assistantId,
    launchSpaceId: spaceId,
    workingSpaceId: null,
    studio,
    canReach,
    grants,
  });
  const { data: detail, isLoading } = useIntegrationDetail(
    row?.active ? entry.id : undefined,
    spaceId,
  );
  const tools = toolsGiven(entry, detail);
  const problem =
    row === null || row?.active === false
      ? { said: t("assistant.integrationOff"), to: page, deed: t("agents:detail.activate") }
      : readiness && !readiness.inert && connectionStatus(readiness) !== "ready"
        ? { ...connectionProblem(readiness.resolution, t), to: connections }
        : tools.pending > 0
          ? {
              said: t("agents:integrationTools.review.notice", { count: tools.pending }),
              to: page && integrationConfigurationHref(page, "tools"),
              deed: t("agents:run.unavailableTools.manage"),
            }
          : null;
  const given = [
    tools.names
      ? tools.names.length > 0
        ? t("transcript.run.tools", { count: tools.names.length })
        : t("agents:editor.toolsNone")
      : t(entry.tools === "*" ? "agents:editor.toolsAll" : "agents:editor.toolsDefault"),
    entry.api_access &&
      t(API_ACCESS_LABEL_KEYS[apiAccessLevel(entry.api_access)], { ns: "agents" }),
  ];
  return (
    <Row
      icon={<PackageIcon type="integration" size="sm" icon={row?.manifest.icon} />}
      name={row?.manifest.display_name ?? entry.id}
      badge={entry.required && <RequiredBadge testId={`integration-required-${entry.id}`} />}
      detail={isLoading ? <SkeletonLine className="w-32" /> : given.filter(Boolean).join(" · ")}
      detailTitle={tools.names?.join(", ")}
      to={page}
      below={
        problem && (
          <div className="flex items-center justify-between gap-3">
            <span className="text-warning min-w-0 text-xs break-words">{problem.said}</span>
            {problem.to && (
              <Button
                size="sm"
                variant="outline"
                className="shrink-0 max-sm:h-10"
                render={<Link to={problem.to} />}
              >
                {problem.deed}
              </Button>
            )}
          </div>
        )
      }
    />
  );
}

/** Whether the assistant may propose a change of its own settings, an integration included. */
function proposesSettings(given: readonly AgentIntegrationEntry[]): boolean {
  const tools = given.find(({ id }) => id === PLATFORM_INTEGRATION_ID)?.tools;
  return tools === "*" || !!tools?.includes("propose_settings");
}

/** Why the server's verdict leaves the integration without an account, and the deed that settles it. */
function connectionProblem(
  resolution: Readiness["resolution"],
  t: TFunction<string[]>,
): { said: string; deed: string } {
  const code = resolution.error_code ?? resolution.warning?.code;
  if (code === "not_connected") {
    return {
      said: t("assistant.integrationNotConnected"),
      deed: t("agents:detail.integrationConnect"),
    };
  }
  if (code === "needs_reconnection") {
    // One that nothing identifies is replaced: the Connexions tab offers that.
    const renewable = resolution.candidates.some(
      ({ id, needs_reconnection, allowed_actions }) =>
        needs_reconnection &&
        resolution.resolved_connection_ids.includes(id) &&
        allowed_actions.includes("reconnect"),
    );
    return {
      said: t("assistant.integrationExpired"),
      deed: t(renewable ? "common:btn.reconnect" : "assistant.integrationConnections"),
    };
  }
  if (code === "must_choose_connection") {
    return { said: t("assistant.integrationNotChosen"), deed: t("assistant.integrationChoose") };
  }
  return {
    said:
      requiredNoneLabel(resolution) ??
      unboundLabel(resolution.warning) ??
      (code && refusalMessage({ code })) ??
      t("assistant.integrationUnusable"),
    deed: t("assistant.integrationConnections"),
  };
}

/**
 * The tools a selection comes to: the ones it can call, and how many wait for the organization's
 * decision. `names` is `null` where only the catalog, unread or empty, would tell.
 */
function toolsGiven(
  { tools }: AgentIntegrationEntry,
  detail: IntegrationDetailWire | undefined,
): { names: string[] | null; pending: number } {
  const selection = tools ?? (detail && (detail.default_tools ?? []));
  const catalog = detail?.tool_catalog ?? [];
  if (selection === undefined || (selection === "*" && catalog.length === 0)) {
    return { names: null, pending: 0 };
  }
  const statuses = new Map(catalog.map(({ name, status }) => [name, status]));
  const names = selection === "*" ? [...statuses.keys()] : selection;
  return {
    names: names.filter((name) => isUsableToolStatus(statuses.get(name))),
    pending: names.filter((name) => statuses.get(name) === "pending").length,
  };
}
