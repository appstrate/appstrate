// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, TriangleAlert, X } from "lucide-react";
import { packageSightPermissions } from "@appstrate/core/permissions";
import type { ConsumingAgentSummary } from "@appstrate/shared-types";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuTrigger,
} from "@appstrate/ui/components/dropdown-menu";
import { useAgentsConsumingIntegration } from "../../hooks/use-integrations";
import { packageDetailQueryOptions } from "../../hooks/use-packages";
import { useCurrentOrgId } from "../../hooks/use-org";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import { usePermissions } from "../../hooks/use-permissions";
import { errorMessage, toastError } from "../../lib/mutation-error";
import {
  addAgent,
  agentScopes,
  missingScopes,
  removeAgent,
  type ScopeSelection,
  type ScopeTarget,
} from "./connect-scope-choice";
import { TextSkeleton } from "../loading-skeletons";

/**
 * The agents of the space the checklist is filled for. Choosing one ticks the scopes it needs
 * on this auth, read from its `integrations_configuration`; removing it unticks what it alone
 * brought. The connection is not pinned to any of them.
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
  const qc = useQueryClient();
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const { can } = usePermissions();
  const canSeeAgents = packageSightPermissions("agent").some(can);
  const list = useAgentsConsumingIntegration(canSeeAgents ? target.packageId : undefined);
  const [picking, setPicking] = useState(false);

  const add = async ({ agent_package_id: id, display_name: name }: ConsumingAgentSummary) => {
    setPicking(true);
    try {
      const agent = await qc.ensureQueryData(
        packageDetailQueryOptions("agent", { orgId, spaceId }, id),
      );
      const entry = agent.dependencies.integrations.find((i) => i.id === target.packageId);
      const scopes = entry
        ? agentScopes(target.choice, target.manifest, target.authKey, entry)
        : [];
      onChange((prev) => addAgent(prev, { id, name, scopes }));
    } catch (err) {
      toastError(err);
    } finally {
      setPicking(false);
    }
  };

  return (
    <AgentQuickFillMenu
      authKey={target.authKey}
      list={list}
      picking={picking}
      selected={selection.agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        missing: missingScopes(selection, agent).map(scopeLabel),
      }))}
      onAdd={(agent) => void add(agent)}
      onRemove={(id) => onChange((prev) => removeAgent(prev, id))}
    />
  );
}

/** The quick-fill's view: the chosen agents as removable chips, then the menu to choose from. */
export function AgentQuickFillMenu({
  authKey,
  list,
  picking,
  selected,
  onAdd,
  onRemove,
}: {
  authKey: string;
  list: { data?: readonly ConsumingAgentSummary[]; isLoading: boolean; error: unknown };
  picking: boolean;
  selected: { id: string; name: string; missing: string[] }[];
  onAdd: (agent: ConsumingAgentSummary) => void;
  onRemove: (agentId: string) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const agents = list.data ?? [];
  if (!list.isLoading && !list.error && agents.length === 0) return null;
  const id = `connect-scopes-agent-${authKey}`;
  const isSelected = (agentId: string) => selected.some((a) => a.id === agentId);

  return (
    <div className="flex flex-col gap-1">
      {list.isLoading ? (
        <TextSkeleton lines={1} />
      ) : list.error ? (
        <p className="text-destructive text-xs" data-testid={`${id}-error`}>
          {errorMessage(list.error)}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {selected.map((agent) => (
            <Badge
              key={agent.id}
              variant={agent.missing.length > 0 ? "warning" : "secondary"}
              className="gap-1"
              data-testid={`${id}-chip-${agent.id}`}
            >
              {agent.missing.length > 0 && <TriangleAlert className="size-3" aria-hidden />}
              {agent.name}
              <button
                type="button"
                className="hover:bg-foreground/10 relative -mr-1 rounded-full p-0.5 after:absolute after:-inset-2"
                aria-label={t("integration.auth.scopeChoice.removeAgent", { agent: agent.name })}
                onClick={() => onRemove(agent.id)}
              >
                <X className="size-3" aria-hidden />
              </button>
            </Badge>
          ))}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={selected.length === 0 ? "-ml-2" : undefined}
                  disabled={picking}
                  data-testid={id}
                />
              }
            >
              {t("integration.auth.scopeChoice.fillForAgent")}
              <ChevronDown className="ml-1" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {agents.map((a) => (
                <DropdownMenuCheckboxItem
                  key={a.agent_package_id}
                  checked={isSelected(a.agent_package_id)}
                  onCheckedChange={(checked) => (checked ? onAdd(a) : onRemove(a.agent_package_id))}
                >
                  {a.display_name}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      {selected
        .filter((agent) => agent.missing.length > 0)
        .map((agent) => (
          <p
            key={agent.id}
            className="text-muted-foreground text-xs"
            role="status"
            data-testid={`${id}-missing-${agent.id}`}
          >
            {t("integration.auth.scopeChoice.agentMissing", {
              agent: agent.name,
              scopes: agent.missing.join(", "),
            })}
          </p>
        ))}
    </div>
  );
}
