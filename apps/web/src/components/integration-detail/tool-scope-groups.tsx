// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import {
  isToolIncluded,
  missingScopes,
  toolSourceId,
  type ScopeSelection,
  type ToolOption,
} from "./connect-scope-choice";
import { MissingScopes, ScopeGroup } from "./scope-group";

/** The other tools shown before "show the rest", and the count from which a search is offered. */
const FOLD_AFTER = 6;

/**
 * The tools a connection can be asked to allow: the integration's default tools, then the
 * others. Ticking one ticks the scopes it needs. A tool left unticked that the ticked scopes
 * make usable anyway says so: the connection grants scopes, not tools.
 */
export function ToolScopeGroups({
  formId,
  tools,
  selection,
  covered,
  onToggle,
  scopeLabels,
}: {
  formId: string;
  tools: ToolOption[];
  selection: ScopeSelection;
  /** `coveredScopes(selection, target)`, computed once by the caller. */
  covered: ReadonlySet<string>;
  onToggle: (tool: ToolOption) => void;
  scopeLabels: (scopes: string[]) => string[];
}) {
  const { t } = useTranslation("settings");
  const [query, setQuery] = useState("");
  const [unfolded, setUnfolded] = useState(false);

  const needle = query.trim().toLowerCase();
  const matches = (tool: ToolOption) =>
    !needle || `${tool.name} ${tool.description ?? ""}`.toLowerCase().includes(needle);
  const defaults = tools.filter((tool) => tool.isDefault && matches(tool));
  const others = tools.filter((tool) => !tool.isDefault && matches(tool));
  // The fold never hides a tool the ticked scopes already allow: it would be granted unseen.
  const shown =
    needle || unfolded
      ? others
      : others.filter(
          (tool, index) => index < FOLD_AFTER || isToolIncluded(selection, covered, tool),
        );
  const hidden = others.length - shown.length;

  const row = (tool: ToolOption) => {
    const id = `${formId}-tool-${tool.name}`;
    const missing = missingScopes(selection, covered, toolSourceId(tool.name));
    return (
      <CheckboxField
        key={tool.name}
        id={id}
        label={
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-xs">{tool.name}</span>
            {isToolIncluded(selection, covered, tool) && (
              <Badge variant="secondary" data-testid={`${id}-included`}>
                {t("integration.auth.scopeChoice.toolIncluded")}
              </Badge>
            )}
          </span>
        }
        description={
          missing.length > 0 ? (
            <MissingScopes labels={scopeLabels(missing)} testId={`${id}-missing`} />
          ) : (
            <span className="line-clamp-2">
              {tool.description ?? scopeLabels(tool.scopes).join(", ")}
            </span>
          )
        }
        checked={selection.sources.some((s) => s.id === toolSourceId(tool.name))}
        onCheckedChange={() => onToggle(tool)}
        data-testid={id}
      />
    );
  };

  return (
    <>
      {tools.length > FOLD_AFTER && (
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // Enter in the search must not submit the connect form.
            if (e.key === "Enter") e.preventDefault();
          }}
          placeholder={t("integration.auth.scopeChoice.toolSearch")}
          aria-label={t("integration.auth.scopeChoice.toolSearch")}
          data-testid={`${formId}-tool-search`}
        />
      )}
      {defaults.length > 0 && (
        <ScopeGroup legend={t("integration.auth.scopeChoice.groupDefaultTools")}>
          {defaults.map(row)}
        </ScopeGroup>
      )}
      {others.length > 0 && (
        <ScopeGroup
          legend={t(
            tools.some((tool) => tool.isDefault)
              ? "integration.auth.scopeChoice.groupOtherTools"
              : "integration.auth.scopeChoice.groupTools",
          )}
        >
          {shown.map(row)}
          {hidden > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 self-start"
              onClick={() => setUnfolded(true)}
              data-testid={`${formId}-tool-unfold`}
            >
              {t("integration.auth.scopeChoice.toolUnfold", { count: hidden })}
            </Button>
          )}
        </ScopeGroup>
      )}
      {needle && defaults.length + others.length === 0 && (
        <p className="text-muted-foreground text-xs">
          {t("integration.auth.scopeChoice.toolNoMatch")}
        </p>
      )}
    </>
  );
}
