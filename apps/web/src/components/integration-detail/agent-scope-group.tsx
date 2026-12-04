// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useQueries } from "@tanstack/react-query";
import { packageSightPermissions } from "@appstrate/core/permissions";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { useAgentsConsumingIntegration } from "../../hooks/use-integrations";
import { packageDetailQueryOptions } from "../../hooks/use-packages";
import { useCurrentOrgId } from "../../hooks/use-org";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { usePermissions } from "../../hooks/use-permissions";
import { errorMessage } from "../../lib/mutation-error";
import {
  agentScopes,
  missingScopes,
  toggleSource,
  type ScopeSelection,
  type ScopeTarget,
} from "./connect-scope-choice";
import { scopeLabels } from "../integration-connect/scope-labels";
import { TextSkeleton } from "../loading-skeletons";
import { MissingScopes, ScopeGroup } from "./scope-group";

/** One agent of the list: what it needs on this auth once its declaration is read. */
interface AgentRow {
  id: string;
  name: string;
  /** Labels of the selectable scopes it needs; absent while loading or on a failed read. */
  needs?: string[];
  error?: unknown;
  checked: boolean;
  /** Labels of the scopes it needs that were unticked by hand. */
  missing: string[];
}

/**
 * The agents of the space the checklist can be filled for, each with the scopes it needs on
 * this auth, read from its `integrations_configuration`. Ticking one ticks those scopes;
 * unticking it unticks what it alone brought. The connection is not pinned to any of them.
 */
export function AgentScopeGroup({
  selection,
  covered,
  onChange,
  ...target
}: ScopeTarget & {
  selection: ScopeSelection;
  /** `coveredScopes(selection, target)`, computed once by the caller. */
  covered: ReadonlySet<string>;
  onChange: (update: (prev: ScopeSelection) => ScopeSelection) => void;
}) {
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const { can } = usePermissions();
  const canSeeAgents = packageSightPermissions("agent").some(can);
  const list = useAgentsConsumingIntegration(canSeeAgents ? target.packageId : undefined);
  const agents = list.data ?? [];
  const details = useQueries({
    queries: agents.map((a) =>
      packageDetailQueryOptions("agent", { orgId, spaceId }, a.agent_package_id),
    ),
  });

  const labels = (scopes: string[]) => scopeLabels(target.manifest, target.authKey, scopes);
  const scopesOf = (index: number): string[] | undefined => {
    const detail = details[index]?.data;
    if (!detail) return undefined;
    const entry = detail.dependencies.integrations.find((i) => i.id === target.packageId);
    return entry ? agentScopes(target.choice, target.manifest, target.authKey, entry) : [];
  };

  const rows = agents.map((a, index): AgentRow => {
    const scopes = scopesOf(index);
    return {
      id: a.agent_package_id,
      name: a.display_name,
      needs: scopes && labels(scopes),
      error: details[index]?.error ?? undefined,
      checked: selection.sources.some((s) => s.id === a.agent_package_id),
      missing: labels(missingScopes(selection, covered, a.agent_package_id)),
    };
  });

  return (
    <AgentScopeList
      authKey={target.authKey}
      list={list}
      rows={rows}
      onToggle={(id) => {
        const index = agents.findIndex((a) => a.agent_package_id === id);
        const scopes = scopesOf(index);
        const label = agents[index]?.display_name || id;
        if (scopes) onChange((prev) => toggleSource(prev, { id, label, scopes }));
      }}
    />
  );
}

/** The group's view: one checkbox per agent, saying what it needs or what it is missing. */
export function AgentScopeList({
  authKey,
  list,
  rows,
  onToggle,
}: {
  authKey: string;
  list: { isLoading: boolean; error: unknown };
  rows: AgentRow[];
  onToggle: (agentId: string) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  if (!list.isLoading && !list.error && rows.length === 0) return null;
  const id = `connect-scopes-agent-${authKey}`;

  return (
    <ScopeGroup legend={t("integration.auth.scopeChoice.groupAgents")} data-testid={id}>
      {list.isLoading ? (
        <TextSkeleton lines={2} />
      ) : list.error ? (
        <p className="text-destructive text-xs" data-testid={`${id}-error`}>
          {errorMessage(list.error)}
        </p>
      ) : (
        rows.map((row) => (
          <CheckboxField
            key={row.id}
            id={`${id}-${row.id}`}
            label={row.name}
            description={<AgentNeeds row={row} testId={`${id}-${row.id}`} />}
            checked={row.checked}
            disabled={!row.needs?.length}
            onCheckedChange={() => onToggle(row.id)}
            data-testid={`${id}-${row.id}`}
          />
        ))
      )}
    </ScopeGroup>
  );
}

function AgentNeeds({ row, testId }: { row: AgentRow; testId: string }) {
  const { t } = useTranslation("settings");
  if (row.error) return <span className="text-destructive">{errorMessage(row.error)}</span>;
  if (!row.needs) return null;
  if (row.missing.length > 0) {
    return <MissingScopes labels={row.missing} testId={`${testId}-missing`} />;
  }
  return row.needs.length > 0
    ? row.needs.join(", ")
    : t("integration.auth.scopeChoice.agentNeedsNothing");
}
