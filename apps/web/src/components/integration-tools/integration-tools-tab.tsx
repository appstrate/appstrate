// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's « Outils » on its sheet: what its tools are for the whole organization. The
 * server's listing and the way to read it again, the tools waiting for a decision and the queue
 * that reviews them, the rule for the tools the server adds or changes, then every tool, grouped by
 * what the server says it does, with ONE status and ONE control each (the « Autorisé » switch, or
 * « Examiner »). Its aside says what a connection asks for.
 *
 * Decisions (approve, block, the rule) are the organization's and apply at once, for a holder of
 * `org-integrations:configure` or a writer of the package's home; any other reader reads them. The
 * declaration (each tool's required scopes, the wildcard) is the manifest's: the draft's writer
 * edits it here (`edit`), saved and published with the draft.
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FilePlus2, ListPlus, Pencil, Plus, Trash2, Undo2, Wrench } from "lucide-react";
import { asRecord } from "@appstrate/core/safe-json";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import {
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
  hasOAuthAuth,
  isToolWithoutPermission,
  reviewItems,
  reviewKey,
  type ReviewItem,
  TOOL_ADMISSION_KEYS,
  type ToolAdmission,
  type ToolPolicy,
} from "../../lib/integration-tool-policy";
import type { ToolSnapshot } from "../../lib/integration-tool-snapshot";
import { usePanelListParams } from "../../lib/list-params";
import { memberLabel } from "../../lib/members";
import type { MenuAction } from "../../lib/menu-action";
import {
  admittedByRule,
  groupRows,
  orgToolRows,
  requestedScopes,
  toolRowDeeds,
} from "../../lib/org-tool-governance";
import { matchesSearch } from "../../lib/strings";
import { scopedAuthKeys, toolStatusFilter } from "../../lib/tool-status";
import { ConfirmModal } from "../confirm-modal";
import { ListToolbar } from "../list-toolbar";
import { Modal } from "../modal";
import { ScopeBadges } from "../package-detail/package-tool-catalog";
import { PageActionsMenu } from "../page-actions-menu";
import { EmptyState, NoMatchState } from "../page-states";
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
import { ToolPolicyForm } from "./tool-draft-controls";
import { ToolGroupTable } from "./tool-group-table";
import type { ToolTableRow } from "./tool-labels";
import { ToolReviewQueue } from "./tool-review-queue";

/** Each confirmed write's dialog, spelled out so the locale audit sees every key. */
const CONFIRM = {
  block: {
    title: "integrationTools.block.title",
    description: "integrationTools.block.description",
    confirm: "integrationTools.block.confirm",
  },
  revoke: {
    title: "integrationTools.revoke.title",
    description: "integrationTools.revoke.description",
    confirm: "integrationTools.revoke.button",
  },
} as const;

export interface IntegrationToolsTabProps {
  packageId: string;
  /** The integration read in the sheet's space: its manifest and its wildcard. */
  detail: Pick<IntegrationDetailWire, "manifest" | "allow_undeclared_tools">;
  /** The tool policy view ({@link useToolPolicyView}): each tool judged, the decisions, the rule. */
  policy: ToolPolicy;
  /** A remote MCP server: its listing, the review and the rule apply (a local catalog is declared). */
  remote: boolean;
  /** The server's last listing and the way to ask for another; absent for a server never listed (SSE). */
  snapshot?: ToolSnapshot;
  /** The reader decides for the organization (`org-integrations:configure`, or the home's writer). */
  decides: boolean;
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
    <div className="@container/strip flex flex-col gap-3" data-testid="integration-tool-snapshot">
      <div className="flex flex-col gap-3 rounded-lg border p-4 @xl/strip:flex-row @xl/strip:items-start @xl/strip:justify-between">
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
          {summary && snapshot?.connectionLabel && (
            <p className="text-muted-foreground text-xs">
              {t("integrationTools.strip.connection", { label: snapshot.connectionLabel })}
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
          <div className="shrink-0 @xl/strip:max-w-xs">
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
  policy,
  remote,
  snapshot,
  decides,
  forkable,
  edit,
}: IntegrationToolsTabProps) {
  const { t } = useTranslation(["agents", "common"]);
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
  // The write waiting for its confirmation; kept while the dialog fades out.
  const [confirm, setConfirm] = useState<{
    action: keyof typeof CONFIRM;
    name: string;
    open: boolean;
  } | null>(null);
  // A rule that approves tools waiting now, held for its confirmation; kept while the dialog fades out.
  const [ruleChange, setRuleChange] = useState<{
    rule: ToolAdmission;
    admitted: ReturnType<typeof admittedByRule>;
    open: boolean;
  } | null>(null);
  // The queue as it stood when it opened, and the tool it opened on.
  const [queue, setQueue] = useState<{ items: ReviewItem[]; start: string } | null>(null);

  const policies = edit ? getToolsPolicy(edit.manifest) : null;
  const auths = getAuths(asRecord(edit?.manifest ?? detail.manifest));
  // Only an OAuth auth asks for scopes: without one, no tool has any to show.
  const oauth = hasOAuthAuth(auths);
  const rows: ToolTableRow[] = orgToolRows({
    policy,
    drafted: policies
      ? new Map(policies.map((policy) => [policy.name, policy.requiredScopes]))
      : undefined,
  }).map((row) => ({
    ...row,
    // A tool only the draft declares has no verdict yet: its scopes are flagged all the same.
    scopesUnknown:
      oauth &&
      isToolWithoutPermission({
        status: row.status === "draft" ? undefined : row.status,
        permissions: row.permissions,
      }),
  }));
  const byName = new Map(rows.map((row) => [row.name, row]));
  const pending = rows.filter((row) => row.status === "pending");
  const items = decides
    ? reviewItems(
        pending.map((row) => row.name),
        policy,
      )
    : [];
  const changed = pending.filter((row) => row.changed).length;
  // Approvals a stricter rule never withdraws: a change that grants some is confirmed first.
  const changeRule = (rule: ToolAdmission) => {
    const admitted = admittedByRule(items, rule);
    if (admitted.length === 0) admission.set(rule);
    else setRuleChange({ rule, admitted, open: true });
  };
  const status = toolStatusFilter(rows, list, t);
  const shown = rows.filter(
    (row) =>
      matchesSearch(list.search, [row.name, row.description]) &&
      (status.values.length === 0 || status.values.includes(row.status)),
  );
  const requested = requestedScopes(
    rows,
    Object.fromEntries(
      auths.filter((auth) => auth.type === "oauth2").map((auth) => [auth.key, auth.requiredScopes]),
    ),
  );
  const decideReason = decides ? undefined : t("integrationTools.decideReason");

  const openQueue = (name?: string) => {
    const first = name ? items.find((item) => item.name === name) : items[0];
    if (first) setQueue({ items, start: reviewKey(first) });
  };
  const onToggle = (row: ToolTableRow, checked: boolean) =>
    checked
      ? writes.unblock(row.name)
      : setConfirm({ action: "block", name: row.name, open: true });

  // Declaring a listed tool edits the draft; saving and publishing stay the author's.
  const declared = new Set(Object.keys(asRecord(edit?.manifest.tools_policy)));
  const toDeclare = edit ? declarableTools(policy.tools).filter((name) => !declared.has(name)) : [];
  const deedContext = {
    drafted: policies && new Set(policies.map((policy) => policy.name)),
    toDeclare,
    saved: new Set(
      policy.tools.filter((tool) => tool.origin === "declared").map((tool) => tool.name),
    ),
    decides,
  };
  const commit = (next: ToolPolicyState[]) =>
    edit && edit.onChange(setToolsPolicy(edit.manifest, next));
  const rowMenu = (row: ToolTableRow): MenuAction[] => {
    const deeds = toolRowDeeds(row, deedContext);
    return [
      {
        id: "edit",
        label: t("integrationEditor.toolsPolicy.editScopes"),
        icon: Pencil,
        hidden: !deeds.editScopes,
        onSelect: () => setPolicyTarget(row.name),
        testId: `tool-edit-scopes-${row.name}`,
      },
      {
        id: "declare",
        label: t("integrationTools.declare.button"),
        icon: FilePlus2,
        hidden: !deeds.declare,
        onSelect: () => edit?.onChange(declareTools(edit.manifest, [row.name])),
        testId: `tool-declare-${row.name}`,
      },
      {
        id: "remove",
        label: t("integrationEditor.toolsPolicy.remove"),
        icon: Trash2,
        destructive: true,
        hidden: !deeds.removePolicy,
        onSelect: () => commit((policies ?? []).filter((policy) => policy.name !== row.name)),
        testId: `tool-remove-policy-${row.name}`,
      },
      {
        id: "revoke",
        label: t("integrationTools.revoke.button"),
        icon: Undo2,
        destructive: true,
        hidden: !deeds.revoke,
        disabled: writes.isBusy(row.name),
        onSelect: () => setConfirm({ action: "revoke", name: row.name, open: true }),
        testId: `tool-revoke-${row.name}`,
      },
    ];
  };
  const hasRowMenu = rows.some((row) => rowMenu(row).some((action) => !action.hidden));

  return (
    <div className="@container/tools flex flex-col gap-6" data-testid="integration-tools-tab">
      {!decides && <RoleLimitNotice>{decideReason}</RoleLimitNotice>}
      {edit && (
        <Alert variant="info" size="sm" role="note" data-testid="integration-tools-draft-note">
          <AlertDescription>{t("integrationTools.tab.draftNote")}</AlertDescription>
        </Alert>
      )}
      {/* The aside goes beside the tables only where they keep at least ~45rem; above it, under them. */}
      <div className={cn("grid gap-6", oauth && "@5xl/tools:grid-cols-[minmax(0,1fr)_18rem]")}>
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
          {pending.length > 0 && (
            <Alert
              variant="warning"
              role="note"
              data-testid="tool-review-notice"
              action={
                items.length > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => openQueue()}
                    data-testid="tool-review-start"
                  >
                    {t("integrationTools.review.start", { count: items.length })}
                  </Button>
                ) : undefined
              }
            >
              <AlertTitle>
                {t("integrationTools.review.notice", { count: pending.length })}
              </AlertTitle>
              <AlertDescription>
                {t(
                  decides
                    ? "integrationTools.review.noticeDescription"
                    : "integrationTools.review.noticeDescriptionReader",
                  {
                    list: [
                      pending.length > changed
                        ? t("integrationTools.review.noticeNew", {
                            count: pending.length - changed,
                          })
                        : null,
                      changed > 0
                        ? t("integrationTools.review.noticeChanged", { count: changed })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(", "),
                  },
                )}
              </AlertDescription>
            </Alert>
          )}
          {remote && (
            <ToolAdmissionRule
              value={admission.pendingValue ?? policy.tool_admission}
              open={detail.allow_undeclared_tools}
              disabled={!decides || admission.isPending}
              onChange={changeRule}
            />
          )}

          <div className="flex flex-col">
            <ListToolbar
              search={{
                value: list.search,
                onChange: list.setSearch,
                placeholder: t("packageTools.search"),
              }}
              filters={status.filters}
              onReset={list.reset}
              actions={
                edit && (
                  <PageActionsMenu
                    actions={[
                      {
                        id: "add-tool",
                        label: t("integrationEditor.toolsPolicy.addTool"),
                        icon: Plus,
                        onSelect: () => setPolicyTarget("new"),
                      },
                      {
                        id: "declare-all",
                        label: t("integrationTools.declare.all"),
                        icon: ListPlus,
                        hidden: toDeclare.length === 0,
                        onSelect: () => edit.onChange(declareTools(edit.manifest, toDeclare)),
                        testId: "tool-declare-all",
                      },
                    ]}
                  />
                )
              }
            />
            <p className="text-muted-foreground mb-4 text-xs">
              {t("integrationTools.group.caption")}
            </p>
            <div className="flex flex-col gap-4">
              {rows.length === 0 ? (
                <EmptyState icon={Wrench} message={t("packageTools.empty")} compact />
              ) : shown.length === 0 ? (
                <NoMatchState message={t("packageTools.noMatch")} onReset={list.reset} />
              ) : (
                groupRows(shown).map((group) => (
                  <ToolGroupTable
                    key={group.kind}
                    kind={group.kind}
                    rows={group.rows}
                    scoped={oauth}
                    namesAuth={scopedAuthKeys(rows).length > 1}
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
          </div>
        </div>

        {oauth && (
          <aside aria-label={t("integrationTools.aside.label")}>
            <section
              className="flex flex-col gap-2 rounded-lg border p-4"
              data-testid="tool-requested-scopes"
            >
              <h3 className="text-sm font-medium">{t("integrationTools.aside.scopes.title")}</h3>
              {requested.length === 0 ? (
                <p className="text-muted-foreground text-sm">
                  {t("integrationTools.aside.scopes.none")}
                </p>
              ) : (
                requested.map(({ auth, scopes }) => (
                  <div key={auth} className="flex flex-col gap-1.5">
                    {requested.length > 1 && (
                      <p className="text-muted-foreground font-mono text-xs">{auth}</p>
                    )}
                    <div className="flex flex-wrap gap-1.5">
                      <ScopeBadges permissions={{ [auth]: scopes }} namesAuth={false} />
                    </div>
                  </div>
                ))
              )}
              <p className="text-muted-foreground text-xs">
                {t("integrationTools.aside.scopes.blocked")}
              </p>
              <ToolsWithoutPermissionNotice
                names={rows
                  .filter((row) => row.scopesUnknown && row.status === "available")
                  .map((row) => row.name)}
                onEdit={policies ? setPolicyTarget : undefined}
                forkOf={forkable ? packageId : undefined}
              />
            </section>
          </aside>
        )}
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
            authKeys={auths.map((auth) => auth.key)}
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
        open={!!confirm?.open}
        onClose={() => setConfirm((prev) => prev && { ...prev, open: false })}
        title={confirm ? t(CONFIRM[confirm.action].title, { name: confirm.name }) : ""}
        description={confirm ? t(CONFIRM[confirm.action].description) : ""}
        confirmLabel={confirm ? t(CONFIRM[confirm.action].confirm) : ""}
        variant="destructive"
        isPending={confirm ? writes.isPending(confirm.action, confirm.name) : false}
        onConfirm={() =>
          confirm &&
          writes[confirm.action](confirm.name, () => setConfirm({ ...confirm, open: false }))
        }
      />
      <ConfirmModal
        open={!!ruleChange?.open}
        onClose={() => setRuleChange((prev) => prev && { ...prev, open: false })}
        title={
          ruleChange
            ? t("integrationTools.rule.confirm.title", { count: ruleChange.admitted.length })
            : ""
        }
        description={
          ruleChange
            ? t("integrationTools.rule.confirm.description", {
                count: ruleChange.admitted.length,
                rule: t(TOOL_ADMISSION_KEYS[ruleChange.rule].title),
              })
            : ""
        }
        confirmLabel={t("integrationTools.rule.confirm.submit")}
        variant="default"
        isPending={admission.isPending}
        onConfirm={() =>
          ruleChange &&
          admission.set(ruleChange.rule, () => setRuleChange({ ...ruleChange, open: false }))
        }
      >
        {ruleChange && (
          <ul className="flex flex-col gap-1 text-sm" data-testid="tool-rule-admitted">
            {ruleChange.admitted.map((tool) => (
              <li key={tool.name} className="flex items-center gap-2">
                <code className="font-mono">{tool.name}</code>
                {tool.kind === "destructive" && (
                  <Badge variant="destructive">{t("integrationTools.group.destructive")}</Badge>
                )}
              </li>
            ))}
          </ul>
        )}
      </ConfirmModal>
      {queue && (
        <ToolReviewQueue
          key={queue.start}
          items={queue.items}
          start={queue.start}
          rows={byName}
          scoped={oauth}
          writes={writes}
          nameOf={nameOf}
          onClose={() => setQueue(null)}
        />
      )}
    </div>
  );
}
