// SPDX-License-Identifier: Apache-2.0

/**
 * The published server's tools, decided in one go for the organization: the ticked ones are
 * approved, the others blocked, and the rule for the tools to come set when asked. Nothing here
 * holds the reader back: « Décider plus tard » leaves every tool waiting.
 */

import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { PendingButton } from "@/components/app-ui/pending-button";
import { useMemberName } from "../../hooks/use-actor-name";
import type { useDecideTools, useToolSnapshotRefresh } from "../../hooks/use-integrations";
import type { useToolBatchReview } from "../../hooks/use-tool-batch-review";
import type { ToolSnapshot } from "../../lib/integration-tool-snapshot";
import type { WizardToolsPhase } from "../../lib/integration-wizard";
import { approvalsOf, splitBySelection } from "../../lib/tool-batch-decision";
import { ServerReadControl } from "../integration-editor/server-read-control";
import { ToolBatchList } from "../integration-tools/tool-batch-list";
import { ToolBatchRefusals } from "../integration-tools/tool-batch-refusals";
import {
  SnapshotTruncatedNote,
  SnapshotWithoutConnectionNote,
} from "../integration-tools/tool-snapshot-notes";
import { ToolBatchListSkeleton } from "../loading-skeletons";
import { ErrorState } from "../page-states";
import { WizardSection } from "./wizard-section";

export interface ToolsStepProps {
  phase: Exclude<WizardToolsPhase, "loading" | "settled">;
  /** The tools on screen and which are ticked. */
  review: ReturnType<typeof useToolBatchReview>;
  policyError: unknown;
  /** The organization already approves the tools to come: nothing to ask. */
  futureApproved: boolean;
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
  review,
  policyError,
  futureApproved,
  scoped,
  snapshot,
  read,
  decision,
  onLater,
}: ToolsStepProps) {
  const { t } = useTranslation("agents");
  const consequenceId = useId();
  const nameOf = useMemberName();
  const [approveFuture, setApproveFuture] = useState(false);
  const { selected, unselected } = splitBySelection(review.tools, review.unticked);
  const refused = decision.data?.refused ?? [];

  // The pressed button is disabled or gone while its request runs: the focus waits on the status.
  const status = useRef<HTMLParagraphElement>(null);
  const focusStatus = () => status.current?.focus({ preventScroll: true });
  const readServer = (connectionId?: string) => {
    focusStatus();
    read.run(connectionId);
  };
  const submit = () => {
    focusStatus();
    decision.mutate(
      {
        approve: approvalsOf(selected),
        block: unselected.map((tool) => tool.name),
        ...(approveFuture ? { rule: "auto" as const } : {}),
      },
      { onSuccess: () => setApproveFuture(false) },
    );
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
        ref={status}
        tabIndex={-1}
        role="status"
        className="text-sm outline-none empty:hidden"
        data-testid="integration-wizard-tools-status"
      >
        {phase === "reading"
          ? t("integrationWizard.tools.reading")
          : phase === "waiting"
            ? t("integrationTools.review.notice", { count: review.tools.length })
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
      {(phase === "waiting" || phase === "refused") && (
        <>
          <SnapshotWithoutConnectionNote snapshot={snapshot} />
          <SnapshotTruncatedNote snapshot={snapshot} />
        </>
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
          onRun={readServer}
          buttonTestId="integration-wizard-read"
        />
      )}
      {phase === "waiting" && (
        <>
          <ToolBatchList
            {...review}
            disabled={decision.isPending}
            scoped={scoped}
            nameOf={nameOf}
          />
          {!futureApproved && (
            <CheckboxField
              id="integration-wizard-future-tools"
              label={t("integrationWizard.tools.future")}
              description={t("integrationWizard.tools.futureHelp")}
              checked={approveFuture}
              disabled={decision.isPending}
              onCheckedChange={setApproveFuture}
            />
          )}
          {/* A tool the server changes comes back for review only while the rule holds it. */}
          {!futureApproved && !approveFuture && (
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
              data-testid="integration-wizard-approve"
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
