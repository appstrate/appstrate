// SPDX-License-Identifier: Apache-2.0

/**
 * The review of one tool waiting for the organization's decision: what changed since its approval,
 * its parameters, its scopes, its raw definition, and the decision under it. Approving or blocking
 * closes the dialog.
 */

import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Ban, Check } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";
import type { OrgToolPolicyWrites } from "../../hooks/use-integrations";
import type { ReviewItem } from "../../lib/integration-tool-policy";
import { toolStatusLabel } from "../../lib/tool-status";
import { Modal } from "../modal";
import type { ToolTableRow } from "./tool-labels";
import { ToolApprovalLine, ToolReviewContent } from "./tool-review-content";

/** « À examiner » or « Définition modifiée », as the tab and every catalog say it. */
const waitingLabel = (item: ReviewItem, t: TFunction<string>) =>
  toolStatusLabel({ status: "pending", modified: item.approved !== null }, t);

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
  /** The tab's row of the tool: its scopes. */
  row: Pick<ToolTableRow, "permissions"> | undefined;
  /** The integration has an OAuth auth: the tool's scopes are shown. */
  scoped: boolean;
  nameOf: (userId: string) => string | null;
}) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid={`tool-review-${item.name}`}>
      <div className="flex flex-col gap-2">
        <h3 className="font-mono text-base font-medium break-all">{item.name}</h3>
        <div>
          <Badge variant="warning" className="font-normal">
            {waitingLabel(item, t)}
          </Badge>
        </div>
        <ToolApprovalLine name={item.name} approved={item.approved} nameOf={nameOf} />
      </div>
      <ToolReviewContent item={item} permissions={row?.permissions} scoped={scoped} />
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
        <p className="text-muted-foreground border-t pt-3 text-xs" data-testid="tool-review-scope">
          {t("integrationTools.review.scope")}
        </p>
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
  row: ToolTableRow | undefined;
  /** The integration has an OAuth auth: the tool's scopes are shown. */
  scoped: boolean;
  writes: OrgToolPolicyWrites;
  nameOf: (userId: string) => string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation("agents");
  const busy = writes.isAnyPending;
  const fingerprint = item.fingerprint;
  return (
    <Modal
      onClose={onClose}
      title={t("integrationTools.review.title")}
      className="sm:max-w-3xl"
      actions={
        <>
          <Button
            type="button"
            variant="outline"
            className="text-destructive sm:mr-auto"
            disabled={busy}
            onClick={() => writes.block(item.name, onClose)}
            aria-label={t("integrationTools.review.blockTool", { name: item.name })}
            data-testid="tool-review-block"
          >
            {writes.isPending("block", item.name) ? <Spinner /> : <Ban />}
            {t("integrationTools.review.block")}
          </Button>
          <Button
            type="button"
            disabled={busy || fingerprint === null}
            onClick={() =>
              fingerprint !== null && writes.approve([{ name: item.name, fingerprint }], onClose)
            }
            aria-label={t("integrationTools.review.approveTool", { name: item.name })}
            data-testid="tool-review-approve"
          >
            {writes.isPending("approve", item.name) ? <Spinner /> : <Check />}
            {t("integrationTools.review.approve")}
          </Button>
        </>
      }
    >
      <ToolReviewBody item={item} row={row} scoped={scoped} nameOf={nameOf} />
    </Modal>
  );
}
