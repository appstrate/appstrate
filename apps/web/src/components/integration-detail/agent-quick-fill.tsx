// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useQueries } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { packageSightPermissions } from "@appstrate/core/permissions";
import type { ConsumingAgentSummary } from "@appstrate/shared-types";
import { Separator } from "@appstrate/ui/components/separator";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { useAgentsConsumingIntegration } from "../../hooks/use-integrations";
import { packageDetailQueryOptions } from "../../hooks/use-packages";
import { useCurrentOrgId } from "../../hooks/use-org";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { usePermissions } from "../../hooks/use-permissions";
import { errorMessage } from "../../lib/mutation-error";
import {
  addAgent,
  agentScopes,
  missingScopes,
  removeAgent,
  type ScopeSelection,
  type ScopeTarget,
} from "./connect-scope-choice";
import { TextSkeleton } from "../loading-skeletons";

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
export function AgentQuickFill({
  selection,
  onChange,
  scopeLabel,
  ...target
}: ScopeTarget & {
  selection: ScopeSelection;
  onChange: (update: (prev: ScopeSelection) => ScopeSelection) => void;
  scopeLabel: (scope: string) => string;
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

  const scopesOf = (index: number): string[] | undefined => {
    const detail = details[index]?.data;
    if (!detail) return undefined;
    const entry = detail.dependencies.integrations.find((i) => i.id === target.packageId);
    return entry ? agentScopes(target.choice, target.manifest, target.authKey, entry) : [];
  };

  const rows = agents.map((a, index): AgentRow => {
    const chosen = selection.agents.find((s) => s.id === a.agent_package_id);
    return {
      id: a.agent_package_id,
      name: a.display_name,
      needs: scopesOf(index)?.map(scopeLabel),
      error: details[index]?.error ?? undefined,
      checked: chosen !== undefined,
      missing: chosen ? missingScopes(selection, chosen).map(scopeLabel) : [],
    };
  });

  return (
    <AgentQuickFillList
      authKey={target.authKey}
      list={list}
      rows={rows}
      onToggle={(id) => {
        const index = agents.findIndex((a) => a.agent_package_id === id);
        const scopes = scopesOf(index);
        const agent: ConsumingAgentSummary | undefined = agents[index];
        if (!agent || !scopes) return;
        onChange((prev) =>
          prev.agents.some((s) => s.id === id)
            ? removeAgent(prev, id)
            : addAgent(prev, { id, name: agent.display_name, scopes }),
        );
      }}
    />
  );
}

/** The quick-fill's view: one checkbox per agent, saying what it needs or what it is missing. */
export function AgentQuickFillList({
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
    <>
      <Separator />
      <fieldset className="flex min-w-0 flex-col gap-2" data-testid={id}>
        <legend className="mb-2 text-xs font-medium">
          {t("integration.auth.scopeChoice.groupAgents")}
        </legend>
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
              disabled={!row.needs}
              onCheckedChange={() => onToggle(row.id)}
              data-testid={`${id}-${row.id}`}
            />
          ))
        )}
      </fieldset>
    </>
  );
}

function AgentNeeds({ row, testId }: { row: AgentRow; testId: string }) {
  const { t } = useTranslation("settings");
  if (row.error) return <span className="text-destructive">{errorMessage(row.error)}</span>;
  if (!row.needs) return null;
  if (row.missing.length > 0) {
    return (
      <span
        className="text-warning inline-flex items-center gap-1"
        data-testid={`${testId}-missing`}
      >
        <TriangleAlert className="size-3 shrink-0" aria-hidden />
        {t("integration.auth.scopeChoice.agentMissing", { scopes: row.missing.join(", ") })}
      </span>
    );
  }
  return row.needs.length > 0
    ? row.needs.join(", ")
    : t("integration.auth.scopeChoice.agentNeedsNothing");
}
