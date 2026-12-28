// SPDX-License-Identifier: Apache-2.0

/**
 * The integrations the assistant is given, one list for the chat, its schedules and its launches,
 * changed and connected on its agent's ordinary pages, in the reader's personal space.
 */

import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { packageSightPermissions } from "@appstrate/core/permissions";
import type { AgentIntegrationEntry } from "@appstrate/shared-types";
import { Card } from "@appstrate/ui/components/card";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { toolsSummary } from "../../components/agent-editor/tool-selection";
import { IntegrationStatusBadge } from "../../components/integration-connect/integration-status-badge";
import { RequiredBadge } from "../../components/integration-detail/required-badge";
import { AssistantRowsSkeleton } from "../../components/loading-skeletons";
import { PackageIcon } from "../../components/package-icon";
import { ErrorState } from "../../components/page-states";
import { SettingsGroup } from "../../components/settings/setting-row";
import type { Assistant } from "../../hooks/use-assistant";
import { useCanReach } from "../../hooks/use-can-reach";
import { useAgentConnectionReadiness, useIntegrationsById } from "../../hooks/use-integrations";
import { packageDetailQueryOptions } from "../../hooks/use-packages";
import { useRowSpaceGrants } from "../../hooks/use-permissions";
import { useCurrentOrgId, useSheetPath } from "../../hooks/use-scope";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";
import {
  agentConfigurationHref,
  SECTION_PARAM,
  sectionHref,
} from "../../lib/settings-section-href";
import { ListLink, NoRow, Row } from "./assistant-row";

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
  const entries = agent?.dependencies.integrations.filter(
    (entry) => entry.id !== PLATFORM_INTEGRATION_ID,
  );
  return (
    <SettingsGroup
      as="h2"
      title={t("assistant.integrations")}
      description={t("assistant.integrationsHint")}
      aside={
        !agent && !error ? (
          <Skeleton className="ml-auto h-8 w-40 max-sm:h-10" />
        ) : agent?.home_writable && canReach(sheet) ? (
          <ListLink to={sectionHref(sheet, "definition", SECTION_PARAM, "integrations")}>
            {t("assistant.integrationsEdit")}
          </ListLink>
        ) : null
      }
      className="mb-10"
    >
      <Card>
        {!entries ? (
          error ? (
            <ErrorState error={error} compact />
          ) : (
            <AssistantRowsSkeleton integrations />
          )
        ) : entries.length === 0 ? (
          <NoRow>{t("assistant.integrationsEmpty")}</NoRow>
        ) : (
          <IntegrationRows entries={entries} assistantId={id} spaceId={spaceId} />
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
  const { t } = useTranslation("agents");
  const page = usePackagePagePath()("agent", assistantId, spaceId);
  const placed = useIntegrationsById(
    entries.map(({ id }) => id),
    spaceId,
  );
  const readiness = useAgentConnectionReadiness(assistantId, undefined, undefined, spaceId);
  if (placed.error) return <ErrorState error={placed.error} compact />;
  if (placed.isLoading || placed.isPlaceholderData) return <AssistantRowsSkeleton integrations />;
  return (
    <ul className="divide-border divide-y">
      {entries.map(({ id, tools, required }) => {
        const integration = placed.data?.find((row) => row.id === id);
        return (
          <Row
            key={id}
            icon={<PackageIcon type="integration" size="sm" icon={integration?.manifest.icon} />}
            name={integration?.manifest.display_name ?? id}
            badge={required && <RequiredBadge testId={`integration-required-${id}`} />}
            detail={toolsSummary(tools, t)}
            to={page ? agentConfigurationHref(page, "connections") : undefined}
            end={
              <IntegrationStatusBadge
                // A list the reader may not read says nothing of it.
                active={!placed.data || integration?.active === true}
                loading={readiness.isLoading}
                entry={readiness.data?.integrations.find(
                  (item) => item.integration_package_id === id,
                )}
              />
            }
          />
        );
      })}
    </ul>
  );
}
