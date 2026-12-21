// SPDX-License-Identifier: Apache-2.0

/**
 * The published server's tools, decided in one go for the organization: the ticked ones are
 * approved, the others blocked, and the rule for the tools to come set when asked. Nothing here
 * holds the reader back: « Décider plus tard » leaves every tool waiting.
 */

import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { PendingButton } from "@/components/app-ui/pending-button";
import type { useDecideTools, useToolSnapshotRefresh } from "../../hooks/use-integrations";
import { useOrgDetail } from "../../hooks/use-org";
import type { ToolSnapshot } from "../../lib/integration-tool-snapshot";
import type { WizardToolsPhase } from "../../lib/integration-wizard";
import { memberLabel } from "../../lib/members";
import { approvalsOf, splitBySelection, type toolBatch } from "../../lib/tool-batch-decision";
import { ServerReadControl } from "../integration-editor/server-read-control";
import { ToolBatchList } from "../integration-tools/tool-batch-list";
import { ToolBatchRefusals } from "../integration-tools/tool-batch-refusals";
import { ToolBatchListSkeleton } from "../loading-skeletons";
import { ErrorState } from "../page-states";
import { WizardSection } from "./wizard-section";

type ToolBatch = ReturnType<typeof toolBatch>;

export interface ToolsStepProps {
  phase: Exclude<WizardToolsPhase, "loading" | "settled">;
  batch: ToolBatch;
  policyError: unknown;
  /** The organization already allows the tools to come: nothing to ask. */
  futureAllowed: boolean;
  /** The integration has an OAuth auth: a tool's scopes are shown. */
  scoped: boolean;
  snapshot: ToolSnapshot | undefined;
  /** The page's read of the server, begun by the publish. */
  read: Pick<ReturnType<typeof useToolSnapshotRefresh>, "isPending" | "run"> & { error: unknown };
  /** The page's write: its refusals outlive the refresh of the tools. */
  decision: Pick<ReturnType<typeof useDecideTools>, "isPending" | "data" | "variables" | "mutate">;
  onLater: () => void;
}

export function ToolsStep({
  phase,
  batch,
  policyError,
  futureAllowed,
  scoped,
  snapshot,
  read,
  decision,
  onLater,
}: ToolsStepProps) {
  const { t } = useTranslation("agents");
  const consequenceId = useId();
  const members = useOrgDetail().data?.members;
  const nameOf = (userId: string) => {
    const member = members?.find((candidate) => candidate.userId === userId);
    return member ? memberLabel(member) : null;
  };
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [allowFuture, setAllowFuture] = useState(false);
  // What was submitted stays on screen while it is written, whatever a refresh brings meanwhile.
  const [submitted, setSubmitted] = useState<ToolBatch>();
  const shown = decision.isPending && submitted ? submitted : batch;
  const { selected, unselected } = splitBySelection(shown.tools, unticked);
  const refused = decision.data?.refused ?? [];

  const submit = () => {
    setSubmitted(batch);
    decision.mutate({
      approve: approvalsOf(selected),
      block: unselected.map((tool) => tool.name),
      ...(allowFuture ? { rule: "auto" as const } : {}),
    });
  };

  const consequence =
    phase !== "waiting"
      ? null
      : selected.length === 0
        ? t("integrationWizard.tools.nonePicked")
        : unselected.length > 0
          ? t("integrationWizard.tools.willBlock", { count: unselected.length })
          : null;

  return (
    <WizardSection
      title={t("integrationWizard.tools.title")}
      description={t("integrationWizard.tools.description")}
    >
      {/* One live region for the whole step: the end of the read is announced where it was awaited. */}
      <p
        role="status"
        className="text-sm empty:hidden"
        data-testid="integration-wizard-tools-status"
      >
        {phase === "reading"
          ? t("integrationWizard.tools.reading")
          : phase === "waiting"
            ? t("integrationTools.review.notice", { count: shown.tools.length })
            : phase === "unread"
              ? t(
                  read.error
                    ? "integrationWizard.tools.readFailed"
                    : "integrationWizard.tools.unread",
                )
              : null}
      </p>
      {refused.length > 0 && (
        <div className="flex flex-col gap-2">
          <ToolBatchRefusals refused={refused} />
          {decision.variables?.rule && (
            <p className="text-sm" data-testid="integration-wizard-rule-unchanged">
              {t("integrationWizard.tools.ruleUnchanged")}
            </p>
          )}
        </div>
      )}
      {phase === "reading" && <ToolBatchListSkeleton />}
      {phase === "unavailable" && <ErrorState error={policyError} compact />}
      {phase === "unread" && snapshot && (
        <ServerReadControl
          label={t(
            read.error ? "integrationTools.snapshot.refresh" : "integrationWizard.tools.read",
          )}
          blockedBy={snapshot.refreshBlock}
          isPending={read.isPending}
          error={read.error}
          onRun={read.run}
          buttonTestId="integration-wizard-read"
        />
      )}
      {phase === "waiting" && (
        <>
          <ToolBatchList
            tools={shown.tools}
            undecidable={shown.undecidable}
            unticked={unticked}
            onChange={setUnticked}
            disabled={decision.isPending}
            scoped={scoped}
            nameOf={nameOf}
          />
          {!futureAllowed && (
            <CheckboxField
              id="integration-wizard-future-tools"
              label={t("integrationWizard.tools.future")}
              description={t("integrationWizard.tools.futureHelp")}
              checked={allowFuture}
              disabled={decision.isPending}
              onCheckedChange={setAllowFuture}
            />
          )}
          {/* A tool the server changes comes back for review only while the rule holds it. */}
          {!futureAllowed && !allowFuture && (
            <p className="text-muted-foreground max-w-2xl text-xs">
              {t("integrationTools.review.scope")}
            </p>
          )}
        </>
      )}
      <div className="border-border flex flex-col gap-3 border-t pt-4">
        {consequence && (
          <p id={consequenceId} className="text-sm" data-testid="integration-wizard-consequence">
            {consequence}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {phase === "waiting" && (
            <PendingButton
              type="button"
              onClick={submit}
              pending={decision.isPending}
              disabled={selected.length === 0}
              aria-describedby={consequence ? consequenceId : undefined}
              data-testid="integration-wizard-allow"
            >
              {t("integrationWizard.tools.submit", { count: selected.length })}
            </PendingButton>
          )}
          <Button
            type="button"
            variant={phase === "refused" ? "default" : "outline"}
            onClick={onLater}
            disabled={decision.isPending}
            data-testid="integration-wizard-later"
          >
            {t(
              phase === "refused"
                ? "integrationWizard.tools.continue"
                : "integrationWizard.tools.later",
            )}
          </Button>
        </div>
      </div>
    </WizardSection>
  );
}
