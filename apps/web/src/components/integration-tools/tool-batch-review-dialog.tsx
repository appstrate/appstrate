// SPDX-License-Identifier: Apache-2.0

/**
 * The review of every tool waiting for the organization at once, opened from the tab's notice or
 * its list's « Actions » menu: all ticked, then approved or blocked together. An unticked tool
 * keeps waiting, and the rule for the server's changes is left alone. A done decision closes the
 * dialog, unless the server refused tools.
 */

import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Ban, Check } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";
import { useDecideTools } from "../../hooks/use-integrations";
import { useToolBatchReview } from "../../hooks/use-tool-batch-review";
import {
  approvalsOf,
  splitBySelection,
  type RefusedTool,
  type ToolBatch,
} from "../../lib/tool-batch-decision";
import { Modal } from "../modal";
import { ToolBatchList, type ToolBatchListProps } from "./tool-batch-list";
import { ToolBatchRefusals } from "./tool-batch-refusals";

/** The dialog's body. The refusals come last, beside the button that was pressed. */
export function ToolBatchReviewBody({
  refused,
  ...list
}: ToolBatchListProps & { refused: readonly RefusedTool[] }) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="tool-batch-review">
      {list.tools.length === 0 && list.undecidable.length === 0 ? (
        <p className="text-muted-foreground text-sm" data-testid="tool-batch-review-empty">
          {t("integrationTools.batch.review.empty")}
        </p>
      ) : (
        <ToolBatchList {...list} />
      )}
      <ToolBatchRefusals refused={refused} />
      {list.tools.length > 0 && (
        <div className="text-muted-foreground flex flex-col gap-2 border-t pt-3 text-xs">
          <p>{t("integrationTools.batch.review.unselected")}</p>
          <p>{t("integrationTools.review.scope")}</p>
        </div>
      )}
    </div>
  );
}

/** The dialog's two decisions on the ticked tools. */
export function ToolBatchReviewActions({
  count,
  pending,
  onApprove,
  onBlock,
}: {
  /** How many tools are ticked. */
  count: number;
  /** The decision being written. */
  pending: "approve" | "block" | null;
  onApprove: () => void;
  onBlock: () => void;
}) {
  const { t } = useTranslation("agents");
  const disabled = count === 0 || pending !== null;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="text-destructive sm:mr-auto"
        disabled={disabled}
        onClick={onBlock}
        data-testid="tool-batch-review-block"
      >
        {pending === "block" ? <Spinner /> : <Ban />}
        {t("integrationTools.batch.review.blockTools", { count })}
      </Button>
      <Button
        type="button"
        disabled={disabled}
        onClick={onApprove}
        data-testid="tool-batch-review-approve"
      >
        {pending === "approve" ? <Spinner /> : <Check />}
        {t("integrationTools.batch.review.approve", { count })}
      </Button>
    </>
  );
}

export function ToolBatchReviewDialog({
  packageId,
  batch,
  scoped,
  nameOf,
  onClose,
}: Pick<ToolBatchListProps, "scoped" | "nameOf"> & {
  packageId: string;
  batch: ToolBatch;
  onClose: () => void;
}) {
  const { t } = useTranslation("agents");
  const decide = useDecideTools(packageId);
  const review = useToolBatchReview(batch, decide);
  const { selected } = splitBySelection(review.tools, review.unticked);
  const content = useRef<HTMLDivElement>(null);
  const write = (decision: Parameters<typeof decide.mutate>[0]) => {
    // The pressed button is disabled by the write, then by the emptied selection.
    content.current?.focus({ preventScroll: true });
    decide.mutate(decision, {
      onSuccess: ({ refused }) => {
        if (refused.length === 0) onClose();
      },
    });
  };
  const pending = !decide.isPending
    ? null
    : decide.variables.block.length > 0
      ? "block"
      : "approve";
  return (
    <Modal
      onClose={onClose}
      // Closed midway, it could not name the tools the server refuses.
      preventClose={decide.isPending}
      title={t("integrationTools.batch.review.title")}
      className="sm:max-w-3xl"
      actions={
        <ToolBatchReviewActions
          count={selected.length}
          pending={pending}
          onApprove={() => write({ approve: approvalsOf(selected), block: [] })}
          onBlock={() => write({ approve: [], block: selected.map((tool) => tool.name) })}
        />
      }
    >
      <div ref={content} tabIndex={-1} className="min-w-0 outline-none">
        <ToolBatchReviewBody
          {...review}
          disabled={decide.isPending}
          scoped={scoped}
          nameOf={nameOf}
          refused={decide.data?.refused ?? []}
        />
      </div>
    </Modal>
  );
}
