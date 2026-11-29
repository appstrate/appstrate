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
  type ToolPolicyLevel,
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

/** One level's writes: what each tool's deeds call, and which wait. */
export type ToolPolicyWrites = ReturnType<typeof useIntegrationToolPolicyActions>;

/** A decision waiting for its confirmation; `name` is empty when approving many for the space. */
type Confirm = { level: ToolPolicyLevel; name: string } & (
  { action: "block" | "revoke" } | { action: "approve"; items: Approval[]; pin?: boolean }
);

type ConfirmKeys = { title: string; description: string; label: string };

/** The confirmation's locale keys, per level and action (the space approves many, never pins). */
const CONFIRM_KEYS = {
  space: {
    approve: {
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
  },
  organization: {
    approve: {
      title: "integrationTools.policy.confirm.orgApprove.title",
      description: "integrationTools.policy.confirm.orgApprove.description",
      label: "integrationTools.policy.organization.approve",
    },
    pin: {
      title: "integrationTools.policy.confirm.orgPin.title",
      description: "integrationTools.policy.confirm.orgPin.description",
      label: "integrationTools.policy.organization.pin",
    },
    revoke: {
      title: "integrationTools.policy.confirm.orgRevoke.title",
      description: "integrationTools.policy.confirm.orgRevoke.description",
      label: "integrationTools.policy.organization.revoke",
    },
    block: {
      title: "integrationTools.policy.confirm.orgBlock.title",
      description: "integrationTools.policy.confirm.orgBlock.description",
      label: "integrationTools.policy.organization.block",
    },
  },
} as const satisfies {
  [level in ToolPolicyLevel]: Record<"approve" | "revoke" | "block", ConfirmKeys>;
} & { organization: { pin: ConfirmKeys } };

const confirmKeys = (confirm: Confirm): ConfirmKeys =>
  confirm.action === "approve" && confirm.pin
    ? CONFIRM_KEYS.organization.pin
    : CONFIRM_KEYS[confirm.level][confirm.action];

type RowVerb = "unblock" | "pin" | "revoke" | "block";

/** The row deeds of each level: their id, their label and the test id that names them. */
const ROW_DEEDS = {
  space: {
    id: { unblock: "unblock", pin: "pin", revoke: "revoke", block: "block" },
    label: {
      unblock: "integrationTools.policy.unblock",
      pin: "integrationTools.policy.pin",
      revoke: "integrationTools.policy.revoke",
      block: "integrationTools.policy.block",
    },
  },
  organization: {
    id: { unblock: "orgUnblock", pin: "orgPin", revoke: "orgRevoke", block: "orgBlock" },
    label: {
      unblock: "integrationTools.policy.organization.unblock",
      pin: "integrationTools.policy.organization.pin",
      revoke: "integrationTools.policy.organization.revoke",
      block: "integrationTools.policy.organization.block",
    },
  },
} as const satisfies Record<
  ToolPolicyLevel,
  { id: Record<RowVerb, string>; label: Record<RowVerb, string> }
>;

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
  const space = useIntegrationToolPolicyActions(access?.packageId ?? "", "space");
  const organization = useIntegrationToolPolicyActions(access?.packageId ?? "", "organization");
  if (!access) return children(NO_CONTROLS);
  return (
    <ToolPolicyView
      policy={query.data ?? null}
      error={query.data ? null : query.error}
      tools={tools}
      review={access.review}
      declaration={access.declaration}
      banner={access.banner}
      space={space}
      organization={access.organization ? organization : undefined}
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
  space,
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
  /** The working space's writes. */
  space: ToolPolicyWrites;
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
  const writesAt = { space, organization };
  const decides = review || !!organization;
  const decided = decides ? policy : null;
  const items = decided ? reviewItems(tools, decided) : [];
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
  const busy = (name: string) => space.isBusy(name) || (organization?.isBusy(name) ?? false);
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
    const writes = writesAt[target.level];
    return target.action === "approve"
      ? target.items.some((item) => writes?.isPending("approve", item.name) ?? false)
      : (writes?.isPending(target.action, target.name) ?? false);
  };

  /** One level's row deeds, each shown when `offers` says so. */
  const levelActions = (
    level: ToolPolicyLevel,
    writes: ToolPolicyWrites,
    name: string,
    offers: { unblock: boolean; pin: Approval[]; revoke: boolean; block: boolean },
  ): MenuAction[] => {
    const deeds = ROW_DEEDS[level];
    const entry = (
      verb: RowVerb,
      icon: MenuAction["icon"],
      shown: boolean,
      onSelect: () => void,
    ): MenuAction => ({
      id: deeds.id[verb],
      label: t(deeds.label[verb]),
      icon,
      destructive: verb === "revoke" || verb === "block",
      disabled: busy(name),
      hidden: !shown,
      onSelect,
      testId: `tool-${deeds.id[verb]}-${name}`,
    });
    return [
      entry("unblock", Unlock, offers.unblock, () => writes.unblock(name)),
      entry("pin", Pin, offers.pin.length > 0, () =>
        level === "space"
          ? writes.approve(offers.pin)
          : ask({ level, action: "approve", name, items: offers.pin, pin: true }),
      ),
      entry("revoke", Undo2, offers.revoke, () => ask({ level, action: "revoke", name })),
      entry("block", Ban, offers.block, () => ask({ level, action: "block", name })),
    ];
  };

  const rowActions = ({ name }: { name: string }): MenuAction[] => [
    {
      id: "declare",
      label: t("integrationTools.policy.declare.button"),
      icon: FilePlus2,
      hidden: !declaration || !declarable.has(name) || declaration.declared.has(name),
      onSelect: () => declaration?.declare([name]),
      testId: `tool-declare-${name}`,
    },
    // Approving to grant lives on the review card only, beside the definition it makes callable.
    ...(decided && review
      ? levelActions("space", space, name, {
          unblock: spaceBlocked.has(name),
          pin: pinnable(name, new Set([...approved, ...orgApproved])),
          revoke: approved.has(name) && !orgApproved.has(name),
          block: inCatalog.has(name) && !blocked.has(name),
        })
      : []),
    ...(decided && organization
      ? levelActions("organization", organization, name, {
          unblock: orgBlocked.has(name),
          pin: pinnable(name, orgApproved),
          revoke: orgApproved.has(name),
          block: inCatalog.has(name) && !orgBlocked.has(name),
        })
      : []),
  ];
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
  const keys = confirmKeys(confirm ?? { level: "space", action: "block", name: "" });

  return (
    <div className="flex flex-col gap-4" data-testid="integration-tool-policy">
      {banner}
      {children(controls)}
      {decides && (
        <section data-testid="tool-review">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <SettingsHeading
              level="group"
              title={t("integrationTools.policy.review.title")}
              description={t("integrationTools.policy.review.description")}
              className="mb-3"
            />
            {review && approvable.length > 1 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={approvable.some((item) => busy(item.name))}
                onClick={() =>
                  ask({ level: "space", action: "approve", name: "", items: approvable })
                }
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
                          {review && fingerprint !== null && !governed && (
                            <Button
                              type="button"
                              size="sm"
                              disabled={busy(item.name)}
                              aria-label={t("integrationTools.policy.aria.approve", {
                                name: item.name,
                              })}
                              onClick={() => space.approve([{ name: item.name, fingerprint }])}
                            >
                              {space.isPending("approve", item.name) && <Spinner />}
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
                                ask({
                                  level: "organization",
                                  action: "approve",
                                  name: item.name,
                                  items: [{ name: item.name, fingerprint }],
                                })
                              }
                            >
                              {organization.isPending("approve", item.name) && <Spinner />}
                              {t("integrationTools.policy.organization.approve")}
                            </Button>
                          )}
                          {review && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy(item.name)}
                              aria-label={t("integrationTools.policy.aria.block", {
                                name: item.name,
                              })}
                              onClick={() =>
                                ask({ level: "space", action: "block", name: item.name })
                              }
                            >
                              {space.isPending("block", item.name) && <Spinner />}
                              {t("integrationTools.policy.block")}
                            </Button>
                          )}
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
        title={t(keys.title, {
          count: confirm?.action === "approve" ? confirm.items.length : undefined,
          name: confirm?.name ?? "",
        })}
        description={t(keys.description)}
        confirmLabel={t(keys.label)}
        isPending={confirm ? confirmPending(confirm) : false}
        onConfirm={() => {
          if (!confirm) return;
          const writes = writesAt[confirm.level];
          const close = () => setConfirmOpen(false);
          if (confirm.action === "approve") return writes?.approve(confirm.items, close);
          if (confirm.action === "block") return writes?.block(confirm.name, close);
          return writes?.revoke(confirm.name, close);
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
        <ChevronRight className="size-4 transition-transform group-data-panel-open:rotate-90" />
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
