// SPDX-License-Identifier: Apache-2.0

/**
 * The review of one tool waiting for the organization's decision: what changed since its approval,
 * its parameters, its scopes, its raw definition, and the decision under it. Approving or blocking
 * closes the dialog. A blocked tool nobody approved is reviewed here too, on its way back on:
 * approving it lifts the block, closing the dialog leaves it blocked.
 */

import { useTranslation } from "react-i18next";
import { Ban, Check } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";
import type { OrgToolPolicyWrites } from "../../hooks/use-integrations";
import type { ReviewItem } from "../../lib/integration-tool-policy";
import { Modal } from "../modal";
import { orgToolStatusLabel, type ToolTableRow } from "./tool-labels";
import { ToolApprovalLine, ToolReviewContent } from "./tool-review-content";

/**
 * What the dialog shows of one tool: its state and what the server says of it, when it was approved,
 * its description and parameters (marked against the approved definition), its scopes, its raw
 * definition.
 */
function ToolReviewDetail({
  item,
  row,
  scoped,
  nameOf,
}: {
  item: ReviewItem;
  /** The tab's row of the tool: its status and its scopes. */
  row: ToolTableRow;
  /** The integration has an OAuth auth: the tool's scopes are shown. */
  scoped: boolean;
  nameOf: (userId: string) => string | null;
}) {
  const { t } = useTranslation("agents");
  const status = orgToolStatusLabel(row, t, nameOf);
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid={`tool-review-${item.name}`}>
      <div className="flex flex-col gap-2">
        <h3 className="font-mono text-base font-medium break-all">{item.name}</h3>
        <div>
          <Badge variant={status.tone} className="font-normal">
            {status.label}
          </Badge>
        </div>
        <ToolApprovalLine name={item.name} approved={item.approved} nameOf={nameOf} />
      </div>
      <ToolReviewContent item={item} permissions={row.permissions} scoped={scoped} />
    </div>
  );
}

/** The dialog's body: the tool, then what approving it means. */
export function ToolReviewBody(props: Parameters<typeof ToolReviewDetail>[0]) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex flex-col gap-4" data-testid="tool-review-dialog">
      <ToolReviewDetail {...props} />
      {props.item.fingerprint !== null && (
        <div className="text-muted-foreground flex flex-col gap-2 border-t pt-3 text-xs">
          {props.row.block && (
            <p data-testid="tool-review-lifts-block">{t("integrationTools.review.liftsBlock")}</p>
          )}
          <p data-testid="tool-review-scope">{t("integrationTools.review.scope")}</p>
        </div>
      )}
    </div>
  );
}

export function ToolReviewDialog({
  item,
  row,
  scoped,
  writes,
  nameOf,
  onClose,
}: {
  item: ReviewItem;
  row: ToolTableRow;
  /** The integration has an OAuth auth: the tool's scopes are shown. */
  scoped: boolean;
  writes: OrgToolPolicyWrites;
  nameOf: (userId: string) => string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation("agents");
  const busy = writes.isAnyPending;
  const { name, fingerprint } = item;
  const blocked = row.block !== null;
  return (
    <Modal
      onClose={onClose}
      preventClose={busy}
      title={t("integrationTools.review.title")}
      className="sm:max-w-3xl"
      actions={
        <>
          {!blocked && (
            <Button
              type="button"
              variant="outline"
              className="text-destructive sm:mr-auto"
              disabled={busy}
              onClick={() => writes.block(name, onClose)}
              aria-label={t("integrationTools.review.blockTool", { name })}
              data-testid="tool-review-block"
            >
              {writes.isPending("block", name) ? <Spinner /> : <Ban />}
              {t("integrationTools.review.block")}
            </Button>
          )}
          <Button
            type="button"
            disabled={busy || fingerprint === null}
            onClick={() =>
              fingerprint !== null &&
              writes.approve({ name, fingerprint, liftBlock: blocked }, onClose)
            }
            aria-label={t("integrationTools.review.approveTool", { name })}
            data-testid="tool-review-approve"
          >
            {writes.isPending("approve", name) ? <Spinner /> : <Check />}
            {t("integrationTools.review.approve")}
          </Button>
        </>
      }
    >
      <ToolReviewBody item={item} row={row} scoped={scoped} nameOf={nameOf} />
    </Modal>
  );
}
