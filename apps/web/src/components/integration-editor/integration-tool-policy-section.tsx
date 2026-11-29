// SPDX-License-Identifier: Apache-2.0

/**
 * The verdict on a remote integration's tools, set where the tools are listed: each row of the
 * tools table carries its own pin / withdraw / block / unblock deeds (and the author's
 * « declare in the integration »), and the tools that wait for a review (undeclared, or pinned at a
 * definition the server changed) get a card with the definition to read before approving. What the agents may call follows from it
 * (`tool_catalog` statuses). The working space's decisions are for a reader who may configure the
 * integration in the space; the organization's, which hold in every space and which no space
 * lifts, for a holder of `org-integrations:configure`; a tool the organization approved is the
 * organization's alone to approve again (only its approvals count for it). An author editing the draft also declares
 * the listed tools, which needs no policy.
 */
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Ban, ChevronRight, ListPlus, Pin, Undo2, Unlock, FilePlus2 } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { Badge } from "@appstrate/ui/components/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import { Spinner } from "@appstrate/ui/components/spinner";
import {
  useIntegrationToolPolicy,
  useIntegrationToolPolicyActions,
  type ToolPolicyAction,
} from "../../hooks/use-integrations";
import {
  declarableTools,
  reviewItems,
  type CatalogRow,
  type ReviewItem,
  type ToolPolicy,
} from "../../lib/integration-tool-policy";
import type { MenuAction } from "../../lib/menu-action";
import { stableJson } from "../../lib/stable-json";
import { ConfirmModal } from "../confirm-modal";
import { DraftDiffView } from "../draft-diff-view";
import { JsonView } from "../json-view";
import { ToolPolicySkeleton } from "../loading-skeletons";
import { ErrorState } from "../page-states";
import type { PackageTool } from "../package-detail/package-tool-catalog";
import { SettingsHeading } from "../settings/settings-heading";

/** What the draft editor lends: the declared names and the way to declare more. */
export interface ToolDeclaration {
  declared: ReadonlySet<string>;
  declare: (names: string[]) => void;
}

/** What the reader may do about the tools of the integration, and what frames it. */
export interface ToolPolicyAccess {
  packageId: string;
  /** The working space's decisions (approve, block) are offered: the caller's verdict. */
  review: boolean;
  /** The organization's decisions are offered beside them: the caller holds `org-integrations:configure`. */
  organization?: boolean;
  /** Present when the reader edits the draft: tools can be declared in the integration. */
  declaration?: ToolDeclaration;
  /** Drawn above the table: the space the decisions are for, and why they may be out of reach. */
  banner?: ReactNode;
}

/** What the tools table takes from the policy: entries for its menus, rows it lacks. */
export interface ToolPolicyControls {
  /** The tool's entries of the row menu. */
  rowActions: (tool: { name: string }) => MenuAction[];
  /** A write on the tool is in flight: its row waits. */
  isBusy: (name: string) => boolean;
  /** The list-level entries (declare every listed tool). */
  listActions: MenuAction[];
  /** Blocked tools the catalog no longer carries, as rows, so they can still be unblocked. */
  extraRows: PackageTool[];
}

const NO_CONTROLS: ToolPolicyControls = {
  rowActions: () => [],
  isBusy: () => false,
  listActions: [],
  extraRows: [],
};

type Approval = { name: string; fingerprint: string };
type Confirm =
  | { kind: "block" | "revoke" | "orgBlock" | "orgRevoke"; name: string }
  | { kind: "orgApprove"; item: Approval }
  | { kind: "orgPin"; name: string; items: Approval[] }
  | { kind: "approveAll"; items: Approval[] };

/** One level's writes: what each tool's deeds call, and which wait. */
export interface ToolPolicyWrites {
  /** Whether a write of that kind is in flight for that tool: only its own row waits on it. */
  pending: (action: ToolPolicyAction, name: string) => boolean;
  /** Whether any write is in flight for that tool: its row is locked, the others stay usable. */
  isBusy: (name: string) => boolean;
  /** `onDone` runs on success: a confirmation closes then, not on the click. */
  onApprove: (items: Approval[], onDone?: () => void) => void;
  onBlock: (name: string, onDone: () => void) => void;
  onRevoke: (name: string, onDone: () => void) => void;
  onUnblock: (name: string) => void;
}

/** The confirmation's locale keys, per kind. */
const CONFIRM_KEYS = {
  approveAll: {
    title: "integrationTools.policy.confirm.approveAll.title",
    description: "integrationTools.policy.confirm.approveAll.description",
    label: "integrationTools.policy.approveAll",
  },
  revoke: {
    title: "integrationTools.policy.confirm.revoke.title",
    description: "integrationTools.policy.confirm.revoke.description",
    label: "integrationTools.policy.revoke",
  },
  block: {
    title: "integrationTools.policy.confirm.block.title",
    description: "integrationTools.policy.confirm.block.description",
    label: "integrationTools.policy.block",
  },
  orgApprove: {
    title: "integrationTools.policy.confirm.orgApprove.title",
    description: "integrationTools.policy.confirm.orgApprove.description",
    label: "integrationTools.policy.organization.approve",
  },
  orgPin: {
    title: "integrationTools.policy.confirm.orgPin.title",
    description: "integrationTools.policy.confirm.orgPin.description",
    label: "integrationTools.policy.organization.pin",
  },
  orgRevoke: {
    title: "integrationTools.policy.confirm.orgRevoke.title",
    description: "integrationTools.policy.confirm.orgRevoke.description",
    label: "integrationTools.policy.organization.revoke",
  },
  orgBlock: {
    title: "integrationTools.policy.confirm.orgBlock.title",
    description: "integrationTools.policy.confirm.orgBlock.description",
    label: "integrationTools.policy.organization.block",
  },
} as const satisfies Record<Confirm["kind"], { title: string; description: string; label: string }>;

/** The tool a confirmation names, for its title (none for « approve all »). */
const confirmedName = (confirm: Confirm): string =>
  confirm.kind === "approveAll"
    ? ""
    : confirm.kind === "orgApprove"
      ? confirm.item.name
      : confirm.name;

/**
 * Wraps the tools table: `children` draws it with the controls, the review follows. Without
 * `access` the table stands alone.
 */
export function IntegrationToolPolicySection({
  access,
  tools,
  children,
}: {
  access?: ToolPolicyAccess;
  /** The detail's `tool_catalog`: the statuses say which tools wait. */
  tools: readonly CatalogRow[];
  children: (controls: ToolPolicyControls) => ReactNode;
}) {
  // Only the decisions read the policy (the space's read carries the organization's rows too):
  // declaring works from the catalog alone.
  const decides = !!access && (access.review || !!access.organization);
  const query = useIntegrationToolPolicy(access?.packageId, decides);
  const actions = useIntegrationToolPolicyActions(access?.packageId ?? "", "space");
  const orgActions = useIntegrationToolPolicyActions(access?.packageId ?? "", "organization");
  if (!access) return children(NO_CONTROLS);
  return (
    <ToolPolicyView
      policy={query.data ?? null}
      error={query.data ? null : query.error}
      tools={tools}
      review={access.review}
      declaration={access.declaration}
      banner={access.banner}
      pending={actions.isPending}
      isBusy={actions.isBusy}
      onApprove={actions.approve}
      onBlock={actions.block}
      onRevoke={actions.revoke}
      onUnblock={actions.unblock}
      organization={
        access.organization
          ? {
              pending: orgActions.isPending,
              isBusy: orgActions.isBusy,
              onApprove: orgActions.approve,
              onBlock: orgActions.block,
              onRevoke: orgActions.revoke,
              onUnblock: orgActions.unblock,
            }
          : undefined
      }
    >
      {children}
    </ToolPolicyView>
  );
}

/** The section's structure; `ToolPolicySkeleton` stands for its review while the policy loads. */
export function ToolPolicyView({
  policy,
  error = null,
  tools,
  review,
  declaration,
  banner,
  pending,
  isBusy,
  onApprove,
  onBlock,
  onRevoke,
  onUnblock,
  organization,
  children,
}: {
  /** `null`: not read yet. */
  policy: ToolPolicy | null;
  error?: unknown;
  tools: readonly CatalogRow[];
  /** Approve, block and the review: the space's decisions. */
  review: boolean;
  declaration?: ToolDeclaration;
  banner?: ReactNode;
  /** Whether a write of that kind is in flight for that tool: only its own row waits on it. */
  pending: (action: ToolPolicyAction, name: string) => boolean;
  /** Whether any write is in flight for that tool: its row is locked, the others stay usable. */
  isBusy: (name: string) => boolean;
  /** `onDone` runs on success: a confirmation closes then, not on the click. */
  onApprove: (items: Approval[], onDone?: () => void) => void;
  onBlock: (name: string, onDone: () => void) => void;
  onRevoke: (name: string, onDone: () => void) => void;
  onUnblock: (name: string) => void;
  /** The organization's writes, offered to a holder of `org-integrations:configure`. */
  organization?: ToolPolicyWrites;
  children: (controls: ToolPolicyControls) => ReactNode;
}) {
  const { t } = useTranslation("agents");
  // Blocking, withdrawing an approval and approving many at once change what every agent of the
  // space may call, like deactivating a package there (which asks): they ask too, and so does any
  // decision for the whole organization but unblocking. Approving one tool for the space from its
  // review card, whose definition sits beside the button, and unblocking do not.
  // The target outlives the dialog's close, so its title keeps the name while it fades out.
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const ask = (next: Confirm) => {
    setConfirm(next);
    setConfirmOpen(true);
  };
  const decided = review || organization ? policy : null;
  const items = review && decided ? reviewItems(tools, decided) : [];
  // Each level withdraws and lifts its own rows only: a space never lifts the organization's.
  const namesAt = (rows: readonly { tool_name: string; level: string }[], level: string) =>
    new Set(rows.filter((row) => row.level === level).map((row) => row.tool_name));
  const approved = namesAt(decided?.approvals ?? [], "space");
  // A tool the organization approved is the organization's alone: only its approvals count for it,
  // so no space approves, pins or withdraws it.
  const orgApproved = namesAt(decided?.approvals ?? [], "organization");
  const approvable = items.flatMap((item) =>
    item.fingerprint === null || orgApproved.has(item.name)
      ? []
      : [{ name: item.name, fingerprint: item.fingerprint }],
  );
  const spaceBlocked = namesAt(decided?.blocks ?? [], "space");
  const orgBlocked = namesAt(decided?.blocks ?? [], "organization");
  const blocked = new Set([...spaceBlocked, ...orgBlocked]);
  const busy = (name: string) => isBusy(name) || (organization?.isBusy(name) ?? false);
  const inCatalog = new Set(tools.map((tool) => tool.name));
  const usable = new Set(
    tools.filter((tool) => tool.status === "available").map((tool) => tool.name),
  );
  // Pinning a usable tool that holds no approval at that level approves the definitions listed
  // now: it grants nothing more, so it lives on the row (approving one to grant it sits on its card).
  const pinnable = (name: string, held: ReadonlySet<string>): Approval[] =>
    usable.has(name) && !held.has(name)
      ? (decided?.listed ?? [])
          .filter((listed) => listed.name === name && listed.definition !== null)
          .map((listed) => ({ name, fingerprint: listed.fingerprint }))
      : [];
  const declarable = new Set(declaration ? declarableTools(tools) : []);
  const toDeclare = [...declarable].filter((name) => !declaration?.declared.has(name));

  const confirmPending = (target: Confirm): boolean => {
    switch (target.kind) {
      case "approveAll":
        return target.items.some((item) => pending("approve", item.name));
      case "block":
      case "revoke":
        return pending(target.kind, target.name);
      case "orgApprove":
        return organization?.pending("approve", target.item.name) ?? false;
      case "orgPin":
        return organization?.pending("approve", target.name) ?? false;
      case "orgBlock":
        return organization?.pending("block", target.name) ?? false;
      case "orgRevoke":
        return organization?.pending("revoke", target.name) ?? false;
    }
  };

  const rowActions = (tool: { name: string }): MenuAction[] => {
    const { name } = tool;
    const disabled = busy(name);
    const out: MenuAction[] = [];
    if (declaration && declarable.has(name) && !declaration.declared.has(name)) {
      out.push({
        id: "declare",
        label: t("integrationTools.policy.declare.button"),
        icon: FilePlus2,
        onSelect: () => declaration.declare([name]),
        testId: `tool-declare-${name}`,
      });
    }
    // Approving to grant lives on the review card only, beside the definition it makes callable.
    if (!decided) return out;
    if (review) {
      if (spaceBlocked.has(name)) {
        out.push({
          id: "unblock",
          label: t("integrationTools.policy.unblock"),
          icon: Unlock,
          disabled,
          onSelect: () => onUnblock(name),
        });
      }
      const pin = pinnable(name, new Set([...approved, ...orgApproved]));
      if (pin.length > 0) {
        out.push({
          id: "pin",
          label: t("integrationTools.policy.pin"),
          icon: Pin,
          disabled,
          onSelect: () => onApprove(pin),
          testId: `tool-pin-${name}`,
        });
      }
      if (approved.has(name) && !orgApproved.has(name)) {
        out.push({
          id: "revoke",
          label: t("integrationTools.policy.revoke"),
          icon: Undo2,
          destructive: true,
          disabled,
          onSelect: () => ask({ kind: "revoke", name }),
        });
      }
      if (inCatalog.has(name) && !blocked.has(name)) {
        out.push({
          id: "block",
          label: t("integrationTools.policy.block"),
          icon: Ban,
          destructive: true,
          disabled,
          onSelect: () => ask({ kind: "block", name }),
        });
      }
    }
    if (organization) {
      if (orgBlocked.has(name)) {
        out.push({
          id: "orgUnblock",
          label: t("integrationTools.policy.organization.unblock"),
          icon: Unlock,
          disabled,
          onSelect: () => organization.onUnblock(name),
        });
      }
      const orgPin = pinnable(name, orgApproved);
      if (orgPin.length > 0) {
        out.push({
          id: "orgPin",
          label: t("integrationTools.policy.organization.pin"),
          icon: Pin,
          disabled,
          onSelect: () => ask({ kind: "orgPin", name, items: orgPin }),
        });
      }
      if (orgApproved.has(name)) {
        out.push({
          id: "orgRevoke",
          label: t("integrationTools.policy.organization.revoke"),
          icon: Undo2,
          destructive: true,
          disabled,
          onSelect: () => ask({ kind: "orgRevoke", name }),
        });
      }
      if (inCatalog.has(name) && !orgBlocked.has(name)) {
        out.push({
          id: "orgBlock",
          label: t("integrationTools.policy.organization.block"),
          icon: Ban,
          destructive: true,
          disabled,
          onSelect: () => ask({ kind: "orgBlock", name }),
        });
      }
    }
    return out;
  };
  const controls: ToolPolicyControls = {
    rowActions,
    isBusy: busy,
    listActions:
      declaration && toDeclare.length > 0
        ? [
            {
              id: "declare-all",
              label: t("integrationTools.policy.declare.all"),
              icon: ListPlus,
              onSelect: () => declaration.declare(toDeclare),
              testId: "tool-declare-all",
            },
          ]
        : [],
    extraRows: [...blocked]
      .filter((name) => !inCatalog.has(name))
      .map((name) => ({
        name,
        status: "blocked" as const,
        block_level: orgBlocked.has(name) ? ("organization" as const) : ("space" as const),
      })),
  };

  return (
    <div className="flex flex-col gap-4" data-testid="integration-tool-policy">
      {banner}
      {children(controls)}
      {review && (
        <section data-testid="tool-review">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <SettingsHeading
              level="group"
              title={t("integrationTools.policy.review.title")}
              description={t("integrationTools.policy.review.description")}
              className="mb-3"
            />
            {approvable.length > 1 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={approvable.some((item) => busy(item.name))}
                onClick={() => ask({ kind: "approveAll", items: approvable })}
                data-testid="tool-approve-all"
              >
                {t("integrationTools.policy.approveAll")}
              </Button>
            )}
          </div>
          {!policy ? (
            error ? (
              <ErrorState error={error} />
            ) : (
              <ToolPolicySkeleton />
            )
          ) : items.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {t("integrationTools.policy.review.none")}
            </p>
          ) : (
            <>
              <p className="text-muted-foreground mb-3 text-sm" data-testid="tool-review-scope">
                {t("integrationTools.policy.review.scope")}
              </p>
              <ul className="flex flex-col gap-3">
                {items.map((item) => {
                  const { fingerprint } = item;
                  const governed = orgApproved.has(item.name);
                  return (
                    <li
                      key={`${item.name}:${item.fingerprint}`}
                      className="flex flex-col gap-3 rounded-lg border p-4"
                      data-testid={`tool-review-${item.name}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="flex min-w-0 flex-col gap-1">
                          <span className="text-sm font-medium break-words">{item.name}</span>
                          {item.description && (
                            // The whole description is in the definition below.
                            <span className="text-muted-foreground line-clamp-3 text-sm break-words">
                              {item.description}
                            </span>
                          )}
                          <div className="flex flex-wrap items-center gap-2 empty:hidden">
                            {item.approved && (
                              <Badge variant="outline" className="w-fit">
                                {t("integrationTools.policy.review.changed")}
                              </Badge>
                            )}
                            {/* The server's own claims about itself: labelled as such, never a verdict. */}
                            {item.hints.readOnly && (
                              <Badge variant="secondary" className="w-fit font-normal">
                                {t("integrationTools.policy.review.hint.readOnly")}
                              </Badge>
                            )}
                            {item.hints.destructive && (
                              <Badge variant="destructive" className="w-fit font-normal">
                                {t("integrationTools.policy.review.hint.destructive")}
                              </Badge>
                            )}
                          </div>
                        </div>
                        <div className="flex shrink-0 flex-wrap gap-2">
                          {fingerprint !== null && !governed && (
                            <Button
                              type="button"
                              size="sm"
                              disabled={busy(item.name)}
                              aria-label={t("integrationTools.policy.aria.approve", {
                                name: item.name,
                              })}
                              onClick={() => onApprove([{ name: item.name, fingerprint }])}
                            >
                              {pending("approve", item.name) && <Spinner />}
                              {t("integrationTools.policy.approve")}
                            </Button>
                          )}
                          {organization && fingerprint !== null && (
                            <Button
                              type="button"
                              size="sm"
                              variant={governed ? "default" : "outline"}
                              disabled={busy(item.name)}
                              aria-label={t("integrationTools.policy.aria.orgApprove", {
                                name: item.name,
                              })}
                              onClick={() =>
                                ask({ kind: "orgApprove", item: { name: item.name, fingerprint } })
                              }
                            >
                              {organization.pending("approve", item.name) && <Spinner />}
                              {t("integrationTools.policy.organization.approve")}
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy(item.name)}
                            aria-label={t("integrationTools.policy.aria.block", {
                              name: item.name,
                            })}
                            onClick={() => ask({ kind: "block", name: item.name })}
                          >
                            {pending("block", item.name) && <Spinner />}
                            {t("integrationTools.policy.block")}
                          </Button>
                        </div>
                      </div>
                      {governed && !organization && (
                        <p
                          className="text-muted-foreground text-sm"
                          data-testid={`tool-review-organization-${item.name}`}
                        >
                          {t("integrationTools.policy.review.organizationDecides")}
                        </p>
                      )}
                      {/* Many cards: only a changed definition, the one worth a diff, opens by itself. */}
                      <DefinitionCompare
                        item={item}
                        defaultOpen={items.length <= 3 || item.approved !== null}
                      />
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </section>
      )}

      <ConfirmModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={t(CONFIRM_KEYS[confirm?.kind ?? "block"].title, {
          count: confirm?.kind === "approveAll" ? confirm.items.length : undefined,
          name: confirm ? confirmedName(confirm) : "",
        })}
        description={t(CONFIRM_KEYS[confirm?.kind ?? "block"].description)}
        confirmLabel={t(CONFIRM_KEYS[confirm?.kind ?? "block"].label)}
        isPending={confirm ? confirmPending(confirm) : false}
        onConfirm={() => {
          if (!confirm) return;
          const close = () => setConfirmOpen(false);
          switch (confirm.kind) {
            case "approveAll":
              return onApprove(confirm.items, close);
            case "block":
              return onBlock(confirm.name, close);
            case "revoke":
              return onRevoke(confirm.name, close);
            case "orgApprove":
              return organization?.onApprove([confirm.item], close);
            case "orgPin":
              return organization?.onApprove(confirm.items, close);
            case "orgBlock":
              return organization?.onBlock(confirm.name, close);
            case "orgRevoke":
              return organization?.onRevoke(confirm.name, close);
          }
        }}
      />
    </div>
  );
}

/** The listed definition: as a diff against the approved one when this replaces it, as is otherwise. */
function DefinitionCompare({
  item,
  defaultOpen = true,
}: {
  item: ReviewItem;
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation("agents");
  if (item.fingerprint === null) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("integrationTools.policy.review.notListed")}
      </p>
    );
  }
  // Approving makes the tool callable by every agent of the space: what it grants sits next to Approve.
  const current = item.definition;
  const previous = item.approved?.definition ?? null;
  return (
    <Collapsible defaultOpen={defaultOpen}>
      <CollapsibleTrigger className="group text-muted-foreground hover:text-foreground flex items-center gap-1 text-sm">
        <ChevronRight className="size-4 transition-transform group-data-[state=open]:rotate-90" />
        {t("integrationTools.policy.review.definition")}
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2" data-testid={`tool-definition-${item.name}`}>
        {current === null ? (
          <p className="text-muted-foreground text-sm">
            {t("integrationTools.policy.review.definitionTooLarge")}
          </p>
        ) : previous !== null ? (
          <DraftDiffView
            language="json"
            original={stableJson(previous, 2) ?? ""}
            modified={stableJson(current, 2) ?? ""}
            originalLabel={t("integrationTools.policy.review.approvedDefinition")}
            modifiedLabel={t("integrationTools.policy.review.currentDefinition")}
          />
        ) : (
          <JsonView data={current} />
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}
