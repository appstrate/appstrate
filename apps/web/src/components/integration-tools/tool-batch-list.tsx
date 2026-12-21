// SPDX-License-Identifier: Apache-2.0

/**
 * The tools waiting for the organization, ticked or not for one decision on all of them: the
 * read-only ones, then the others, each with its definition one click away, in place. The screen
 * around it owns the selection and what an unticked tool becomes.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { badgeVariants } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { cn } from "@appstrate/ui/cn";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import { FieldLegend, FieldSet } from "@appstrate/ui/components/field";
import { reviewKey } from "../../lib/integration-tool-policy";
import {
  groupBatchTools,
  selectionState,
  splitBySelection,
  withTicked,
  type BatchTool,
  type ToolBatchGroup,
  type UndecidableTool,
} from "../../lib/tool-batch-decision";
import { CheckboxField } from "../app-ui/checkbox-field";
import { ToolApprovalLine, ToolReviewContent } from "./tool-review-content";

const GROUP_LABEL: Record<ToolBatchGroup["id"], string> = {
  readOnly: "integrationTools.batch.group.readOnly",
  write: "integrationTools.batch.group.write",
};

const UNDECIDABLE_LABEL: Record<UndecidableTool["reason"] | "mixed", string> = {
  tooLarge: "integrationTools.batch.undecidable.tooLarge",
  notListed: "integrationTools.batch.undecidable.notListed",
  mixed: "integrationTools.batch.undecidable.mixed",
};

/** Past this many tools the groups start folded: the decision stays in reach. */
const MAX_UNFOLDED = 10;

interface ReviewContext {
  /** The integration has an OAuth auth: a tool's scopes are shown. */
  scoped: boolean;
  nameOf: (userId: string) => string | null;
}

export interface ToolBatchListProps extends ReviewContext {
  tools: readonly BatchTool[];
  undecidable: readonly UndecidableTool[];
  /** The names left unticked; every other tool is ticked. */
  unticked: ReadonlySet<string>;
  onChange: (unticked: ReadonlySet<string>) => void;
  /** Locks the boxes; the definitions stay readable. */
  disabled?: boolean;
}

/** A tool's open row: every definition that approving it covers. */
export function ToolBatchDetail({ tool, scoped, nameOf }: ReviewContext & { tool: BatchTool }) {
  const { t } = useTranslation("agents");
  const { items } = tool;
  return (
    <div
      className="flex min-w-0 flex-col gap-4 border-t px-3 py-4"
      data-testid={`tool-batch-detail-${tool.name}`}
    >
      <ToolApprovalLine name={tool.name} approved={tool.approved} nameOf={nameOf} />
      {items.map((item, index) => (
        <div key={reviewKey(item)} className="flex min-w-0 flex-col gap-4">
          {items.length > 1 && (
            <h4 className="text-sm font-medium">
              {t("integrationTools.batch.definition", { index: index + 1, total: items.length })}
            </h4>
          )}
          <ToolReviewContent
            item={item}
            permissions={tool.permissions}
            // The scopes are the tool's, whatever its definition: said once.
            scoped={scoped && index === 0}
          />
        </div>
      ))}
    </div>
  );
}

function ToolBatchRow({
  tool,
  ticked,
  disabled,
  onTick,
  ...review
}: ReviewContext & {
  tool: BatchTool;
  ticked: boolean;
  disabled: boolean;
  onTick: (ticked: boolean) => void;
}) {
  const { t } = useTranslation("agents");
  const id = useId();
  return (
    <Collapsible render={<li />} data-testid={`tool-batch-row-${tool.name}`}>
      <div className="flex items-start gap-2 px-3 py-1">
        <CheckboxField
          id={id}
          className="min-w-0 flex-1 py-2"
          label={<span className="py-1 font-mono leading-snug break-all">{tool.name}</span>}
          description={
            (tool.approved || tool.description) && (
              <span className="flex flex-col items-start gap-1">
                {tool.approved && (
                  <span className={cn(badgeVariants({ variant: "warning" }), "font-normal")}>
                    {t("packageTools.state.changed")}
                  </span>
                )}
                {tool.description && (
                  <span className="line-clamp-2 break-words">{tool.description}</span>
                )}
              </span>
            )
          }
          checked={ticked}
          disabled={disabled}
          onCheckedChange={onTick}
          data-testid={`tool-batch-tick-${tool.name}`}
        />
        <CollapsibleTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="group shrink-0"
              aria-label={t("integrationTools.review.openTool", { name: tool.name })}
              data-testid={`tool-batch-open-${tool.name}`}
            />
          }
        >
          <ChevronDown className="transition-transform group-data-panel-open:rotate-180" />
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent>
        <ToolBatchDetail tool={tool} {...review} />
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToolBatchGroupSection({
  group,
  defaultOpen,
  unticked,
  onChange,
  disabled,
  ...review
}: ReviewContext & {
  group: ToolBatchGroup;
  defaultOpen: boolean;
  unticked: ReadonlySet<string>;
  onChange: (unticked: ReadonlySet<string>) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation("agents");
  const id = useId();
  const label = t(GROUP_LABEL[group.id]);
  const state = selectionState(group.tools, unticked);
  return (
    <FieldSet className="min-w-0 gap-0" data-testid={`tool-batch-group-${group.id}`}>
      <FieldLegend className="sr-only">{label}</FieldLegend>
      <Collapsible defaultOpen={defaultOpen} className="overflow-hidden rounded-lg border">
        <div className="bg-muted/40 flex items-center gap-2 px-3 py-1">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Checkbox
              id={id}
              checked={state === "all"}
              indeterminate={state === "some"}
              disabled={disabled}
              onCheckedChange={(ticked) =>
                onChange(
                  withTicked(
                    unticked,
                    group.tools.map((tool) => tool.name),
                    ticked,
                  ),
                )
              }
              data-testid={`tool-batch-group-tick-${group.id}`}
            />
            <label
              htmlFor={id}
              className={cn(
                "py-2 text-sm leading-snug font-medium",
                disabled ? "cursor-not-allowed opacity-70" : "cursor-pointer",
              )}
            >
              {label}
            </label>
            <span
              className="text-muted-foreground ml-auto text-right text-xs tabular-nums"
              data-testid={`tool-batch-group-count-${group.id}`}
            >
              {t("integrationTools.batch.count", {
                selected: splitBySelection(group.tools, unticked).selected.length,
                total: group.tools.length,
              })}
            </span>
          </div>
          <CollapsibleTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="group shrink-0"
                aria-label={t("integrationTools.batch.groupTools", { group: label })}
              />
            }
          >
            <ChevronDown className="transition-transform group-data-panel-open:rotate-180" />
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent render={<ul className="divide-y border-t" />}>
          {group.tools.map((tool) => (
            <ToolBatchRow
              key={tool.name}
              tool={tool}
              ticked={!unticked.has(tool.name)}
              disabled={disabled}
              onTick={(ticked) => onChange(withTicked(unticked, [tool.name], ticked))}
              {...review}
            />
          ))}
        </CollapsibleContent>
      </Collapsible>
    </FieldSet>
  );
}

/** Why some pending tools are not in the list: one line, whatever their number. */
function UndecidableLine({ tools }: { tools: readonly UndecidableTool[] }) {
  const { t } = useTranslation("agents");
  const [first] = tools;
  if (!first) return null;
  const reason = tools.every((tool) => tool.reason === first.reason) ? first.reason : "mixed";
  return (
    <p className="text-muted-foreground text-xs" data-testid="tool-batch-undecidable">
      {t(UNDECIDABLE_LABEL[reason], { count: tools.length })}
    </p>
  );
}

export function ToolBatchList({
  tools,
  undecidable,
  unticked,
  onChange,
  disabled = false,
  scoped,
  nameOf,
}: ToolBatchListProps) {
  const unfolded = tools.length <= MAX_UNFOLDED;
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="tool-batch-list">
      {groupBatchTools(tools).map((group) => (
        <ToolBatchGroupSection
          // A decision can leave few enough tools to unfold them.
          key={`${group.id}:${unfolded}`}
          group={group}
          defaultOpen={unfolded}
          unticked={unticked}
          onChange={onChange}
          disabled={disabled}
          scoped={scoped}
          nameOf={nameOf}
        />
      ))}
      <UndecidableLine tools={undecidable} />
    </div>
  );
}
