// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { cn } from "@appstrate/ui/cn";
import {
  coveredScopes,
  isToolIncluded,
  tickedScopes,
  toggleScope,
  toggleTool,
  type ScopeSelection,
  type ScopeTarget,
  type ToolOption,
} from "./connect-scope-choice";
import { scopeLabels } from "../integration-connect/scope-labels";
import { ToolScopeGroups } from "./tool-scope-groups";
import { AgentScopeGroup } from "./agent-scope-group";
import { ScopeSetGroup } from "./scope-set-group";
import { ScopeGroup } from "./scope-group";

/**
 * The panes that compose a list of scopes, shared by the connect dialog and the permission set
 * editor: what the scopes must allow (tools, agents, and in `connect` mode the organization's
 * permission sets) and, beside it, the requested permissions the person can still tick by hand.
 * Two panes when the integration has tools that need scopes; without, the permissions alone,
 * then the agents. A set is not composed from sets: the editor leaves them out.
 */
export function ScopeComposer({
  mode,
  formId,
  target,
  options: tools,
  selection,
  onSelectionChange,
}: {
  mode: "connect" | "scopeSet";
  formId: string;
  target: ScopeTarget;
  /** `toolOptions(target)`, computed once by the caller. */
  options: ToolOption[];
  selection: ScopeSelection;
  onSelectionChange: (update: (prev: ScopeSelection) => ScopeSelection) => void;
}) {
  const { t } = useTranslation("settings");
  const { choice } = target;
  const ticked = tickedScopes(selection);
  const catalog = target.manifest.auths?.[target.authKey]?.scope_catalog ?? [];
  const covered = coveredScopes(selection, target);
  const included = tools.filter((tool) => isToolIncluded(selection, covered, tool)).length;
  const twoPanes = tools.length > 0;
  const help =
    mode === "connect"
      ? twoPanes
        ? t("integration.auth.scopeChoice.helpTools")
        : t("integration.auth.scopeChoice.help")
      : twoPanes
        ? t("integration.scopeSets.editor.helpTools")
        : t("integration.scopeSets.editor.help");
  const choose = (
    <>
      {mode === "connect" && (
        <ScopeSetGroup {...target} selection={selection} onChange={onSelectionChange} />
      )}
      {twoPanes && (
        <ToolScopeGroups
          formId={formId}
          tools={tools}
          selection={selection}
          covered={covered}
          onToggle={(tool) => onSelectionChange((prev) => toggleTool(prev, tool))}
          scopeLabels={(scopes) => scopeLabels(target.manifest, target.authKey, scopes)}
        />
      )}
      <AgentScopeGroup
        {...target}
        selection={selection}
        covered={covered}
        onChange={onSelectionChange}
      />
    </>
  );

  return (
    <div
      className={cn(
        "flex flex-col gap-4",
        twoPanes && "sm:grid sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] sm:gap-x-6",
      )}
    >
      <p className="text-muted-foreground col-span-full text-xs">{help}</p>
      {twoPanes && <div className="flex min-w-0 flex-col gap-4">{choose}</div>}
      <div
        className={cn(
          "flex min-w-0 flex-col gap-2",
          twoPanes && "bg-muted/40 self-start rounded-lg p-3 sm:sticky sm:top-0",
        )}
      >
        <ScopeGroup
          legend={t("integration.auth.scopeChoice.groupRequested")}
          data-testid={`${formId}-requested`}
        >
          {choice.baseline.map((scope) => {
            const entry = catalog.find((e) => e.value === scope);
            return (
              <CheckboxField
                key={scope}
                id={`${formId}-${scope}`}
                label={<span title={scope}>{entry?.label ?? scope}</span>}
                description={[entry?.description, t("integration.auth.scopeChoice.always")]
                  .filter(Boolean)
                  .join(" · ")}
                checked
                disabled
              />
            );
          })}
          {choice.selectable.map((entry) => {
            const id = `${formId}-${entry.value}`;
            const isTicked = ticked.includes(entry.value);
            const sources = selection.sources.filter(
              (source) => isTicked && source.scopes.includes(entry.value),
            );
            return (
              <CheckboxField
                key={entry.value}
                id={id}
                label={<span title={entry.value}>{entry.label}</span>}
                description={
                  [
                    entry.description,
                    sources.length > 0
                      ? t("integration.auth.scopeChoice.forSources", {
                          sources: sources.map((source) => source.label).join(", "),
                        })
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ") || undefined
                }
                checked={isTicked}
                onCheckedChange={() => onSelectionChange((prev) => toggleScope(prev, entry.value))}
                data-testid={id}
              />
            );
          })}
        </ScopeGroup>
        {mode === "connect" && choice.baseline.length === 0 && ticked.length === 0 && (
          <p className="text-muted-foreground text-xs" data-testid={`${formId}-nothing-requested`}>
            {t("integration.auth.scopeChoice.nothingRequested")}
          </p>
        )}
        {included > 0 && (
          <p className="text-muted-foreground text-xs" data-testid={`${formId}-also-unlocks`}>
            {t("integration.auth.scopeChoice.alsoUnlocks", { count: included })}
          </p>
        )}
      </div>
      {twoPanes && (
        // On a phone the requested pane sits under the tools: this line keeps its count in view.
        <p
          className="bg-background text-muted-foreground sticky -bottom-6 border-t pt-2 pb-6 text-xs sm:hidden"
          data-testid={`${formId}-requested-count`}
        >
          {t("integration.auth.scopeChoice.requestedCount", {
            count: choice.baseline.length + ticked.length,
          })}
        </p>
      )}
      {!twoPanes && choose}
    </div>
  );
}
