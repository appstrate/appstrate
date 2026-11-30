// SPDX-License-Identifier: Apache-2.0

/**
 * Package AFPS › Outils: an integration's tools and the policy each one
 * carries, as one table.
 *
 * The scopes a tool requires come from the package alone (the manifest's
 * `tools_policy`), so they are edited here, per row, in a modal. The catalog
 * is the package's too (the local server's declared `tools[]`, or the
 * `tools_policy` keys), plus, for a remote server, the tools it lists and each
 * space's verdict on them (`status`): what a space approves or blocks is set
 * from the row menus (`IntegrationToolPolicySection`), and which tools an agent
 * calls is chosen in the agent. A tool that waits for a review opens it from its row.
 *
 * The catalog is the server's reading of the SAVED package (empty while the
 * package is being created); the scopes follow the draft, so an applied change
 * shows at once.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { asRecord } from "@appstrate/core/safe-json";
import { useToolSnapshotRefresh } from "../../hooks/use-integrations";
import { formatDateField } from "../../lib/format-date";
import {
  declareTools,
  isToolWithoutPermission,
  type ToolCatalogEntry,
} from "../../lib/integration-tool-policy";
import type { ToolSnapshot } from "../../lib/integration-tool-snapshot";
import { ServerReadControl } from "./server-read-control";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { Switch } from "@appstrate/ui/components/switch";
import { FormItem } from "@/components/app-ui/form-item";
import { Input } from "@appstrate/ui/components/input";
import { Label } from "@appstrate/ui/components/label";
import { Modal } from "../modal";
import { SettingRow, SettingsGroup } from "../settings/setting-row";
import { PageActionsMenu } from "../page-actions-menu";
import { PackageToolCatalog, type PackageTool } from "../package-detail/package-tool-catalog";
import { TableRowActions } from "../table-row-actions";
import {
  IntegrationToolPolicySection,
  type ToolPolicyAccess,
} from "./integration-tool-policy-section";
import { RequiredScopesField } from "./required-scopes-field";
import { ToolsWithoutPermissionNotice } from "./tools-without-permission-notice";
import {
  getAllowUndeclaredTools,
  getAuths,
  isWildcardUsable,
  getToolsPolicy,
  setAllowUndeclaredTools,
  setToolsPolicy,
  type ToolPolicyState,
} from "./utils";

export function IntegrationToolsSection({
  packageId,
  tools,
  allowUndeclaredTools,
  snapshot,
  spacePolicy,
  edit,
  forkable,
}: {
  packageId: string;
  /** The saved package's effective tool catalog (`tool_catalog`). */
  tools: ToolCatalogEntry[];
  /** The server's last listing; absent for a source that has none. */
  snapshot?: ToolSnapshot;
  /** What the reader may do about the tools in the working space, and what frames it. */
  spacePolicy?: ToolPolicyAccess;
  /** Read-only: whether the saved package lets agents call undeclared tools. */
  allowUndeclaredTools?: boolean;
  /** The draft manifest, when the reader may change the package. */
  edit?: { manifest: Record<string, unknown>; onChange: (next: Record<string, unknown>) => void };
  /** Someone else's package: a copy is where its tools' scopes can be declared. */
  forkable?: boolean;
}) {
  const { t } = useTranslation(["agents", "settings", "common"]);
  // The tool being edited, or "new" for a tool added by name.
  const [policyTarget, setPolicyTarget] = useState<string | null>(null);
  const policies = edit ? getToolsPolicy(edit.manifest) : null;

  // The saved catalog, its scopes replaced by the draft's, then the tools the
  // draft declares a policy for that the saved catalog does not list yet.
  const entries: PackageTool[] = [
    ...tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      permissions: policies
        ? policies.find((policy) => policy.name === tool.name)?.requiredScopes
        : tool.policy?.required_scopes,
      status: tool.status,
      origin: tool.origin,
      modified: tool.modified,
      block_level: tool.block_level,
      approval_level: tool.approval_level,
    })),
    ...(policies ?? [])
      .filter((policy) => !tools.some((tool) => tool.name === policy.name))
      .map((policy) => ({ name: policy.name, permissions: policy.requiredScopes })),
  ].map((tool) => ({
    ...tool,
    // The agent picker's flag: a tool of an OAuth integration without a declared scope.
    scopesUnknown: !!snapshot?.oauth && isToolWithoutPermission(tool),
  }));

  const allowUndeclared = edit ? getAllowUndeclaredTools(edit.manifest) : allowUndeclaredTools;
  const commit = (next: ToolPolicyState[]) => edit?.onChange(setToolsPolicy(edit.manifest, next));
  // Declaring a listed tool edits the draft; saving and publishing stay the author's.
  const access: ToolPolicyAccess | undefined =
    spacePolicy && edit
      ? {
          ...spacePolicy,
          declaration: {
            declared: new Set(Object.keys(asRecord(edit.manifest.tools_policy))),
            declare: (names) => edit.onChange(declareTools(edit.manifest, names)),
          },
        }
      : spacePolicy;

  return (
    <div className="flex flex-col gap-4">
      {snapshot && (
        <ToolSnapshotSummary
          packageId={packageId}
          snapshot={snapshot}
          tools={entries}
          onEditScopes={edit ? setPolicyTarget : undefined}
          forkOf={forkable ? packageId : undefined}
        />
      )}
      {edit ? (
        <AllowUndeclaredToggle manifest={edit.manifest} onChange={edit.onChange} />
      ) : (
        allowUndeclared && (
          <Alert variant="warning" size="sm">
            <AlertTitle>
              {t("integration.tools.wildcardNotice.title", { ns: "settings" })}
            </AlertTitle>
            <AlertDescription>
              {t("integration.tools.wildcardNotice.body", { ns: "settings" })}
            </AlertDescription>
          </Alert>
        )
      )}
      <IntegrationToolPolicySection access={access} tools={tools}>
        {(controls) => (
          <PackageToolCatalog
            tools={[...entries, ...controls.extraRows]}
            listedAt={snapshot?.summary?.listed_at}
            rowAction={(tool) => controls.openReview(tool.name)}
            rowActionable={(tool) => controls.reviewable(tool.name)}
            rowActionLabel={(tool) =>
              t("integrationTools.policy.review.dialogTitle", { name: tool.name })
            }
            actions={
              <PageActionsMenu
                actions={[
                  ...(edit
                    ? [
                        {
                          id: "add-tool",
                          label: t("integrationEditor.toolsPolicy.addTool"),
                          icon: Plus,
                          onSelect: () => setPolicyTarget("new"),
                        },
                      ]
                    : []),
                  ...controls.listActions,
                ]}
              />
            }
            rowActions={
              policies || access?.review || access?.organization || access?.declaration
                ? (tool) => (
                    <TableRowActions
                      menuLabel={t("editor.rowActions", { name: tool.name })}
                      isPending={controls.isBusy(tool.name)}
                      actions={[
                        ...(policies
                          ? [
                              {
                                id: "edit",
                                label: t("integrationEditor.toolsPolicy.editScopes"),
                                icon: Pencil,
                                onSelect: () => setPolicyTarget(tool.name),
                              },
                              {
                                id: "remove",
                                label: t("integrationEditor.toolsPolicy.remove"),
                                icon: Trash2,
                                onSelect: () =>
                                  commit(policies.filter((policy) => policy.name !== tool.name)),
                                hidden: !policies.some((policy) => policy.name === tool.name),
                              },
                            ]
                          : []),
                        ...controls.rowActions(tool),
                      ]}
                    />
                  )
                : undefined
            }
          />
        )}
      </IntegrationToolPolicySection>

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
            takenNames={entries.map((entry) => entry.name)}
            onApply={(policy) => {
              const others = policies.filter((candidate) => candidate.name !== policy.name);
              commit([...others, policy]);
              setPolicyTarget(null);
            }}
          />
        </Modal>
      )}
    </div>
  );
}

/**
 * The last listing of the server (when, with which connection, what moved) beside the button that
 * lists again, then what the reader should know of it as notices: a truncated listing, tools
 * without a declared permission and the way to declare it. `tools` is what the table shows: in
 * the editor, the draft's policy.
 */
function ToolSnapshotSummary({
  packageId,
  snapshot,
  tools,
  onEditScopes,
  forkOf,
}: {
  packageId: string;
  snapshot: ToolSnapshot;
  tools: PackageTool[];
  /** Opens a tool's scopes, when the reader edits the draft. */
  onEditScopes?: (name: string) => void;
  /** The package to duplicate to declare them, when the reader does not own it. */
  forkOf?: string;
}) {
  const { t } = useTranslation("agents");
  const refresh = useToolSnapshotRefresh(packageId);
  const { summary, refreshBlock } = snapshot;
  return (
    <div className="flex flex-col gap-3" data-testid="integration-tool-snapshot">
      {/* What the table was read from on the left, the way to read it again on the right. */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-foreground text-sm">
            {summary
              ? t("integrationTools.snapshot.summary", {
                  date: formatDateField(summary.listed_at),
                  added: summary.added,
                  missing: summary.missing,
                  modified: summary.modified,
                })
              : t("integrationTools.snapshot.never")}
          </p>
          {snapshot.connectionLabel && (
            <p className="text-muted-foreground text-xs">
              {t("integrationTools.snapshot.connection", { label: snapshot.connectionLabel })}
            </p>
          )}
          {refreshBlock === null && (
            <p
              className="text-muted-foreground text-xs"
              data-testid="integration-tool-snapshot-hint"
            >
              {t("integrationTools.snapshot.refreshHint")}
            </p>
          )}
        </div>
        {/* Bounded: a refusal and the connections it offers wrap under the button. */}
        <div className="sm:max-w-xs">
          <ServerReadControl
            label={t("integrationTools.snapshot.refresh")}
            blockedBy={refreshBlock}
            isPending={refresh.isPending}
            error={refresh.error}
            onRun={refresh.run}
            buttonTestId="integration-tool-snapshot-refresh"
          />
        </div>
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
      {snapshot.oauth && (
        <ToolsWithoutPermissionNotice
          names={tools.filter(isToolWithoutPermission).map((tool) => tool.name)}
          onEdit={onEditScopes}
          forkOf={forkOf}
        />
      )}
    </div>
  );
}

function ToolPolicyForm({
  authKeys,
  initial,
  isNew,
  takenNames,
  onApply,
}: {
  authKeys: string[];
  initial: ToolPolicyState;
  isNew: boolean;
  takenNames: string[];
  onApply: (policy: ToolPolicyState) => void;
}) {
  const { t } = useTranslation("agents");
  const [policy, setPolicy] = useState(initial);
  const name = policy.name.trim();
  const nameError = !isNew
    ? null
    : !name
      ? t("integrationEditor.toolsPolicy.nameRequired")
      : takenNames.includes(name)
        ? t("integrationEditor.toolsPolicy.nameTaken")
        : null;
  return (
    <div className="flex flex-col gap-5">
      {isNew && (
        <FormItem
          id="tool-policy-name"
          label={t("integrationEditor.toolsPolicy.toolName")}
          error={policy.name ? nameError : undefined}
        >
          <Input
            value={policy.name}
            onChange={(event) => setPolicy((prev) => ({ ...prev, name: event.target.value }))}
            placeholder="list_issues"
            className="font-mono"
          />
        </FormItem>
      )}
      <RequiredScopesField
        authKeys={authKeys}
        value={policy.requiredScopes}
        onChange={(requiredScopes) => setPolicy((prev) => ({ ...prev, requiredScopes }))}
      />
      <div className="flex justify-end">
        <Button
          type="button"
          disabled={nameError !== null}
          onClick={() => onApply({ ...policy, name })}
        >
          {t("editor.apply")}
        </Button>
      </div>
    </div>
  );
}

/** AFPS §7.8: the wildcard needs an auth that can grant any tool wholesale. */
function AllowUndeclaredToggle({
  manifest,
  onChange,
}: {
  manifest: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation("agents");
  const allowUndeclared = getAllowUndeclaredTools(manifest);
  const usable = isWildcardUsable(getAuths(manifest));
  // The grammar of every activation setting (collaborator SSO, for one): a
  // toggle row, its consequence as the description.
  return (
    <SettingsGroup className="mb-4">
      <SettingRow
        variant="toggle"
        className="pb-0"
        label={
          <Label htmlFor="allow-undeclared-tools" className="cursor-pointer">
            {t("integrationEditor.allowUndeclaredTools.label")}
          </Label>
        }
        description={
          <>
            {t("integrationEditor.allowUndeclaredTools.summary")}
            {/* Why the toggle is off stays in view: it is what the reader acts on. */}
            {!usable && (
              <span className="text-destructive mt-1 block">
                {t("integrationEditor.allowUndeclaredTools.requiresWildcardUsableAuth")}
              </span>
            )}
          </>
        }
        details={t("integrationEditor.allowUndeclaredTools.description")}
      >
        <Switch
          id="allow-undeclared-tools"
          data-testid="integration-editor-allow-undeclared-tools"
          checked={allowUndeclared}
          disabled={!usable && !allowUndeclared}
          onCheckedChange={(checked) => onChange(setAllowUndeclaredTools(manifest, checked))}
        />
      </SettingRow>
    </SettingsGroup>
  );
}
