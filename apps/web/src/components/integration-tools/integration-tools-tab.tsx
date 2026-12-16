// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's « Outils » on its sheet: what its tools are for the whole organization. The
 * server's listing and the way to read it again, the tools waiting for a decision and the queue
 * that reviews them, the rule for the tools the server adds or changes, then every tool, grouped by
 * what the server says it does, with ONE status and ONE control each (the « Autorisé » switch, or
 * « Examiner »). Its aside says what a connection asks for, where the decisions hold and who takes
 * them.
 *
 * Decisions (approve, block, the rule) are the organization's and apply at once, for a holder of
 * `org-integrations:configure` or a writer of the package's home; any other reader reads them. The
 * declaration (each tool's required scopes, the wildcard) is the manifest's: the draft's writer
 * edits it here (`edit`), saved and published with the draft.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FilePlus2, ListPlus, Pencil, Plus, Trash2, Undo2 } from "lucide-react";
import { asRecord } from "@appstrate/core/safe-json";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
import {
  useOrgToolPolicy,
  useOrgToolPolicyActions,
  useSetToolAdmission,
  useToolSnapshotRefresh,
  type IntegrationDetailWire,
} from "../../hooks/use-integrations";
import { useOrgDetail } from "../../hooks/use-org";
import { formatDateField } from "../../lib/format-date";
import {
  declarableTools,
  declareTools,
  reviewItems,
  reviewKey,
} from "../../lib/integration-tool-policy";
import type { ToolSnapshot } from "../../lib/integration-tool-snapshot";
import { usePanelListParams } from "../../lib/list-params";
import { memberLabel } from "../../lib/members";
import type { MenuAction } from "../../lib/menu-action";
import {
  availabilityChange,
  filterCounts,
  groupRows,
  orgToolRows,
  requestedScopes,
  reviewCatalog,
  TOOL_FILTERS,
  type ToolFilter,
} from "../../lib/org-tool-governance";
import { matchesSearch } from "../../lib/strings";
import { ConfirmModal } from "../confirm-modal";
import { Modal } from "../modal";
import { ErrorState } from "../page-states";
import { PageActionsMenu } from "../page-actions-menu";
import { RoleLimitNotice } from "../role-limit-notice";
import { TableRowActions } from "../table-row-actions";
import { ServerReadControl } from "../integration-editor/server-read-control";
import { ToolsWithoutPermissionNotice } from "../integration-editor/tools-without-permission-notice";
import {
  getAuths,
  getToolsPolicy,
  setToolsPolicy,
  type ToolPolicyState,
} from "../integration-editor/utils";
import { ToolAdmissionRule } from "./tool-admission-rule";
import { AllowUndeclaredToggle, ToolPolicyForm } from "./tool-draft-controls";
import { ToolGroupTable } from "./tool-group-table";
import type { ToolTableRow } from "./tool-labels";
import { ToolReviewQueue } from "./tool-review-queue";
import { RequestedScopesCard, WhereItAppliesCard, WhoDecidesCard } from "./tools-aside";

/** Each filter's chip, spelled out so the locale audit sees every key. */
const FILTER_LABEL: Record<ToolFilter | "all", string> = {
  all: "integrationTools.filter.all",
  pending: "integrationTools.filter.pending",
  available: "integrationTools.filter.available",
  blocked: "integrationTools.filter.blocked",
  missing: "integrationTools.filter.missing",
};

export interface IntegrationToolsTabProps {
  packageId: string;
  /** The integration read in the sheet's space: its saved catalog, listing summary, auths. */
  detail: IntegrationDetailWire;
  /** A remote MCP server: its listing, the review and the rule apply (a local catalog is declared). */
  remote: boolean;
  /** The server's last listing and the way to ask for another; absent for a server never listed (SSE). */
  snapshot?: ToolSnapshot;
  /** The reader decides for the organization (`org-integrations:configure`, or the home's writer). */
  decides: boolean;
  /** Where the integration runs among the spaces the reader sees. */
  spaces: { active: number; everywhere: boolean };
  /** Someone else's package (a system one): a copy is where its tools' scopes can be declared. */
  forkable: boolean;
  /** The draft manifest, when the reader writes it: required scopes, declarations, the wildcard. */
  edit?: { manifest: Record<string, unknown>; onChange: (next: Record<string, unknown>) => void };
}

/** The listing the table was read from, and the way to read it again. */
function ServerStrip({
  packageId,
  snapshot,
  listedCount,
}: {
  packageId: string;
  snapshot?: ToolSnapshot;
  listedCount: number;
}) {
  const { t } = useTranslation("agents");
  const refresh = useToolSnapshotRefresh(packageId);
  const summary = snapshot?.summary;
  return (
    <div className="flex flex-col gap-3" data-testid="integration-tool-snapshot">
      <div className="flex flex-col gap-3 rounded-lg border p-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-foreground text-sm">
            {!snapshot
              ? t("serverRead.blocked.sse")
              : summary
                ? t("integrationTools.strip.listed", {
                    count: listedCount,
                    date: formatDateField(summary.listed_at),
                  })
                : t("integrationTools.snapshot.never")}
          </p>
          {summary && (
            <p className="text-muted-foreground text-xs">
              {[
                snapshot?.connectionLabel
                  ? t("integrationTools.strip.connection", { label: snapshot.connectionLabel })
                  : null,
                summary.added + summary.modified + summary.missing > 0
                  ? t("integrationTools.strip.moves", {
                      list: [
                        summary.added > 0
                          ? t("integrationTools.strip.added", { count: summary.added })
                          : null,
                        summary.modified > 0
                          ? t("integrationTools.strip.modified", { count: summary.modified })
                          : null,
                        summary.missing > 0
                          ? t("integrationTools.strip.missing", { count: summary.missing })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(", "),
                    })
                  : t("integrationTools.strip.unchanged"),
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
          {snapshot?.refreshBlock === null && (
            <p
              className="text-muted-foreground text-xs"
              data-testid="integration-tool-snapshot-hint"
            >
              {t("integrationTools.snapshot.refreshHint")}
            </p>
          )}
        </div>
        {snapshot && (
          <div className="sm:max-w-xs">
            <ServerReadControl
              label={t("integrationTools.snapshot.refresh")}
              blockedBy={snapshot.refreshBlock}
              isPending={refresh.isPending}
              error={refresh.error}
              onRun={refresh.run}
              buttonTestId="integration-tool-snapshot-refresh"
            />
          </div>
        )}
      </div>
      {summary?.truncated && (
        <Alert
          variant="warning"
          size="sm"
          role="note"
          data-testid="integration-tool-snapshot-truncated"
        >
          <AlertDescription>{t("integrationTools.snapshot.truncated")}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

export function IntegrationToolsTab({
  packageId,
  detail,
  remote,
  snapshot,
  decides,
  spaces,
  forkable,
  edit,
}: IntegrationToolsTabProps) {
  const { t } = useTranslation(["agents", "common"]);
  const policyQuery = useOrgToolPolicy(packageId, decides && remote);
  const policy = policyQuery.data ?? null;
  const writes = useOrgToolPolicyActions(packageId);
  const admission = useSetToolAdmission(packageId);
  const members = useOrgDetail({ enabled: decides }).data?.members;
  const nameOf = (userId: string) => {
    const member = members?.find((candidate) => candidate.userId === userId);
    return member ? memberLabel(member) : null;
  };
  const list = usePanelListParams({ status: "toolStatus", q: "toolSearch" });
  // The tool whose scopes are edited, or "new" for a tool added by name.
  const [policyTarget, setPolicyTarget] = useState<string | null>(null);
  // The tool whose block waits for its confirmation; kept while the dialog fades out.
  const [blocking, setBlocking] = useState<{ name: string; open: boolean } | null>(null);
  const [revoking, setRevoking] = useState<{ name: string; open: boolean } | null>(null);
  // The queue as it stood when it opened, and the tool it opened on.
  const [queue, setQueue] = useState<{
    items: ReturnType<typeof reviewItems>;
    start: string;
  } | null>(null);

  const policies = edit ? getToolsPolicy(edit.manifest) : null;
  const catalog = detail.tool_catalog ?? [];
  // Enforcement follows the saved package: the draft's wildcard counts once published.
  const open = detail.allow_undeclared_tools;
  const oauth = snapshot?.oauth ?? false;
  const rows: ToolTableRow[] = orgToolRows({
    catalog,
    policy,
    open,
    drafted: policies
      ? new Map(policies.map((policy) => [policy.name, policy.requiredScopes]))
      : undefined,
  }).map((row) => ({
    ...row,
    scopesUnknown:
      oauth &&
      (row.status === "available" || row.status === "draft") &&
      Object.values(row.permissions ?? {}).every((scopes) => scopes.length === 0),
  }));
  const byName = new Map(rows.map((row) => [row.name, row]));
  const items = policy && decides ? reviewItems(reviewCatalog(rows), policy) : [];
  const pending = rows.filter((row) => row.status === "pending");
  const changed = pending.filter((row) => row.changed).length;
  const counts = filterCounts(rows);
  const [filter] = list.values("status", TOOL_FILTERS);
  const shown = rows.filter(
    (row) =>
      matchesSearch(list.search, [row.name, row.description]) &&
      (filter === undefined || row.status === filter),
  );
  const authKeys = [
    ...new Set(
      rows.flatMap((row) =>
        Object.entries(row.permissions ?? {})
          .filter(([, scopes]) => scopes.length > 0)
          .map(([auth]) => auth),
      ),
    ),
  ];
  const oauthAuths = getAuths(asRecord(edit?.manifest ?? detail.manifest)).filter(
    (auth) => auth.type === "oauth2",
  );
  const requested = requestedScopes(
    rows,
    Object.fromEntries(oauthAuths.map((auth) => [auth.key, auth.requiredScopes])),
  );
  const decideReason = decides ? undefined : t("integrationTools.decideReason");

  const openQueue = (name?: string) => {
    const first = name ? items.find((item) => item.name === name) : items[0];
    if (first) setQueue({ items, start: reviewKey(first) });
  };
  const onToggle = (row: ToolTableRow, checked: boolean) => {
    const change = availabilityChange(row, checked);
    if (change === "unblock") writes.unblock(row.name);
    if (change === "block") setBlocking({ name: row.name, open: true });
  };

  // Declaring a listed tool edits the draft; saving and publishing stay the author's.
  const declared = new Set(Object.keys(asRecord(edit?.manifest.tools_policy)));
  const toDeclare = edit ? declarableTools(catalog).filter((name) => !declared.has(name)) : [];
  const commit = (next: ToolPolicyState[]) =>
    edit && edit.onChange(setToolsPolicy(edit.manifest, next));
  const rowMenu = (row: ToolTableRow): MenuAction[] => [
    ...(policies
      ? [
          {
            id: "edit",
            label: t("integrationEditor.toolsPolicy.editScopes"),
            icon: Pencil,
            onSelect: () => setPolicyTarget(row.name),
            testId: `tool-edit-scopes-${row.name}`,
          },
          {
            id: "declare",
            label: t("integrationTools.declare.button"),
            icon: FilePlus2,
            hidden: !toDeclare.includes(row.name),
            onSelect: () => edit?.onChange(declareTools(edit.manifest, [row.name])),
            testId: `tool-declare-${row.name}`,
          },
          {
            id: "remove",
            label: t("integrationEditor.toolsPolicy.remove"),
            icon: Trash2,
            destructive: true,
            hidden: !policies.some((policy) => policy.name === row.name),
            onSelect: () => commit(policies.filter((policy) => policy.name !== row.name)),
            testId: `tool-remove-policy-${row.name}`,
          },
        ]
      : []),
    ...(decides
      ? [
          {
            id: "revoke",
            label: t("integrationTools.revoke.button"),
            icon: Undo2,
            destructive: true,
            hidden: row.approval === null,
            disabled: writes.isBusy(row.name),
            onSelect: () => setRevoking({ name: row.name, open: true }),
            testId: `tool-revoke-${row.name}`,
          },
        ]
      : []),
  ];
  const hasRowMenu = rows.some((row) => rowMenu(row).some((action) => !action.hidden));

  return (
    <div className="flex flex-col gap-6" data-testid="integration-tools-tab">
      {!decides && <RoleLimitNotice>{t("integrationTools.decideReason")}</RoleLimitNotice>}
      {edit && (
        <Alert variant="info" size="sm" role="note" data-testid="integration-tools-draft-note">
          <AlertDescription>{t("integrationTools.tab.draftNote")}</AlertDescription>
        </Alert>
      )}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="flex min-w-0 flex-col gap-6">
          {remote && (
            <ServerStrip
              packageId={packageId}
              snapshot={snapshot}
              listedCount={
                rows.filter((row) => row.status !== "missing" && row.status !== "draft").length
              }
            />
          )}
          {decides && policyQuery.error ? <ErrorState error={policyQuery.error} /> : null}
          {pending.length > 0 && (
            <Alert
              variant="warning"
              role="note"
              data-testid="tool-review-notice"
              action={
                decides && items.length > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => openQueue()}
                    data-testid="tool-review-start"
                  >
                    {t("integrationTools.review.start", { count: pending.length })}
                  </Button>
                ) : undefined
              }
            >
              <AlertTitle>
                {t("integrationTools.review.notice", { count: pending.length })}
              </AlertTitle>
              <AlertDescription>
                {t("integrationTools.review.noticeDescription", {
                  list: [
                    pending.length > changed
                      ? t("integrationTools.review.noticeNew", { count: pending.length - changed })
                      : null,
                    changed > 0
                      ? t("integrationTools.review.noticeChanged", { count: changed })
                      : null,
                  ]
                    .filter(Boolean)
                    .join(", "),
                })}
              </AlertDescription>
            </Alert>
          )}
          {remote && (
            <ToolAdmissionRule
              value={policy?.tool_admission ?? null}
              open={open}
              disabledReason={decideReason}
              onChange={admission.set}
            />
          )}

          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={list.search}
                onChange={(event) => list.setSearch(event.target.value)}
                placeholder={t("packageTools.search")}
                aria-label={t("packageTools.search")}
                className="h-8 min-w-40 flex-1 sm:max-w-[280px]"
              />
              <div
                role="group"
                aria-label={t("packageTools.status")}
                className="flex flex-wrap gap-1"
                data-testid="tool-filters"
              >
                {(["all", ...TOOL_FILTERS] as const)
                  .filter((value) => value === "all" || counts[value] > 0)
                  .map((value) => {
                    const active = value === "all" ? filter === undefined : filter === value;
                    return (
                      <Button
                        key={value}
                        type="button"
                        size="sm"
                        variant={active ? "secondary" : "ghost"}
                        aria-pressed={active}
                        onClick={() => list.setValues("status")(value === "all" ? [] : [value])}
                        data-testid={`tool-filter-${value}`}
                      >
                        {t(FILTER_LABEL[value])}
                        <span className="text-muted-foreground tabular-nums">
                          {value === "all"
                            ? rows.filter((row) => row.status !== "draft").length
                            : counts[value]}
                        </span>
                      </Button>
                    );
                  })}
              </div>
              {edit && (
                <div className="ml-auto">
                  <PageActionsMenu
                    actions={[
                      {
                        id: "add-tool",
                        label: t("integrationEditor.toolsPolicy.addTool"),
                        icon: Plus,
                        onSelect: () => setPolicyTarget("new"),
                      },
                      ...(toDeclare.length > 0
                        ? [
                            {
                              id: "declare-all",
                              label: t("integrationTools.declare.all"),
                              icon: ListPlus,
                              onSelect: () => edit.onChange(declareTools(edit.manifest, toDeclare)),
                              testId: "tool-declare-all",
                            },
                          ]
                        : []),
                    ]}
                  />
                </div>
              )}
            </div>
            <p className="text-muted-foreground text-xs">{t("integrationTools.group.caption")}</p>
            {rows.length === 0 ? (
              <p className="text-muted-foreground text-sm">{t("packageTools.empty")}</p>
            ) : shown.length === 0 ? (
              <div className="flex flex-col items-start gap-2">
                <p className="text-muted-foreground text-sm">{t("packageTools.noMatch")}</p>
                <Button type="button" variant="outline" size="sm" onClick={list.reset}>
                  {t("toolbar.reset", { ns: "common" })}
                </Button>
              </div>
            ) : (
              groupRows(shown)
                .filter((group) => group.rows.length > 0)
                .map((group) => (
                  <ToolGroupTable
                    key={group.kind}
                    kind={group.kind}
                    rows={group.rows as ToolTableRow[]}
                    namesAuth={authKeys.length > 1}
                    nameOf={nameOf}
                    decideReason={decideReason}
                    isBusy={writes.isBusy}
                    onReview={openQueue}
                    onToggle={onToggle}
                    onEditScopes={policies ? setPolicyTarget : undefined}
                    rowActions={
                      hasRowMenu
                        ? (row) => (
                            <TableRowActions
                              menuLabel={t("editor.rowActions", { name: row.name })}
                              isPending={writes.isBusy(row.name)}
                              actions={rowMenu(row)}
                            />
                          )
                        : undefined
                    }
                  />
                ))
            )}
          </div>
          {edit && <AllowUndeclaredToggle manifest={edit.manifest} onChange={edit.onChange} />}
        </div>

        <aside className="flex flex-col gap-4" aria-label={t("integrationTools.aside.label")}>
          {oauth && (
            <RequestedScopesCard scopes={requested} namesAuth={requested.length > 1}>
              <ToolsWithoutPermissionNotice
                names={rows
                  .filter((row) => row.scopesUnknown && row.status === "available")
                  .map((row) => row.name)}
                onEdit={policies ? setPolicyTarget : undefined}
                forkOf={forkable ? packageId : undefined}
              />
            </RequestedScopesCard>
          )}
          <WhereItAppliesCard activeSpaces={spaces.active} everywhere={spaces.everywhere} />
          <WhoDecidesCard />
        </aside>
      </div>

      {edit && policies && policyTarget !== null && (
        <Modal
          onClose={() => setPolicyTarget(null)}
          title={
            policyTarget === "new"
              ? t("integrationEditor.toolsPolicy.addTool")
              : t("integrationEditor.toolsPolicy.editTitle", { name: policyTarget })
          }
        >
          <ToolPolicyForm
            authKeys={getAuths(edit.manifest).map((auth) => auth.key)}
            initial={
              policies.find((policy) => policy.name === policyTarget) ?? {
                name: policyTarget === "new" ? "" : policyTarget,
                requiredScopes: {},
              }
            }
            isNew={policyTarget === "new"}
            takenNames={rows.map((row) => row.name)}
            onApply={(policy) => {
              const others = policies.filter((candidate) => candidate.name !== policy.name);
              commit([...others, policy]);
              setPolicyTarget(null);
            }}
          />
        </Modal>
      )}

      <ConfirmModal
        open={!!blocking?.open}
        onClose={() => setBlocking((prev) => prev && { ...prev, open: false })}
        title={t("integrationTools.block.title", { name: blocking?.name ?? "" })}
        description={t("integrationTools.block.description")}
        confirmLabel={t("integrationTools.block.confirm")}
        variant="destructive"
        isPending={blocking ? writes.isPending("block", blocking.name) : false}
        onConfirm={() =>
          blocking && writes.block(blocking.name, () => setBlocking({ ...blocking, open: false }))
        }
      />
      <ConfirmModal
        open={!!revoking?.open}
        onClose={() => setRevoking((prev) => prev && { ...prev, open: false })}
        title={t("integrationTools.revoke.title", { name: revoking?.name ?? "" })}
        description={t("integrationTools.revoke.description")}
        confirmLabel={t("integrationTools.revoke.button")}
        variant="destructive"
        isPending={revoking ? writes.isPending("revoke", revoking.name) : false}
        onConfirm={() =>
          revoking && writes.revoke(revoking.name, () => setRevoking({ ...revoking, open: false }))
        }
      />
      {queue && (
        <ToolReviewQueue
          key={queue.start}
          items={queue.items}
          start={queue.start}
          rows={byName}
          writes={writes}
          nameOf={nameOf}
          onClose={() => setQueue(null)}
        />
      )}
    </div>
  );
}
