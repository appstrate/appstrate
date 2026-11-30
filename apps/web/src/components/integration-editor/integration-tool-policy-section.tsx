// SPDX-License-Identifier: Apache-2.0

/**
 * The verdict on a remote integration's tools, set where the tools are listed: each row of the
 * tools table carries its own pin / withdraw / block / unblock deeds (and the author's
 * « declare in the integration »), and a tool that waits for a review (undeclared, or pinned at a
 * definition the server changed) opens, from its row, a dialog with the definition to read before
 * approving; a notice above the table counts them and opens the first. What the agents may call
 * follows from it (`tool_catalog` statuses). The working space's decisions are for a reader who
 * may configure the integration in the space; the organization's, which hold in every space and
 * which no space lifts, for a holder of `org-integrations:configure`; a tool the organization
 * approved is the organization's alone to approve again (only its approvals count for it). An
 * author editing the draft also declares the listed tools, which needs no policy.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Ban,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  FilePlus2,
  ListPlus,
  Pin,
  ScanSearch,
  Undo2,
  Unlock,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { Badge } from "@appstrate/ui/components/badge";
import { Spinner } from "@appstrate/ui/components/spinner";
import {
  useIntegrationToolPolicy,
  useIntegrationToolPolicyActions,
  type ToolPolicyLevel,
} from "../../hooks/use-integrations";
import {
  declarableTools,
  reviewAfter,
  reviewItems,
  reviewKey,
  type CatalogRow,
  type ReviewItem,
  type ToolPolicy,
} from "../../lib/integration-tool-policy";
import type { MenuAction } from "../../lib/menu-action";
import { stableJson } from "../../lib/stable-json";
import { ConfirmModal } from "../confirm-modal";
import { DraftDiffView } from "../draft-diff-view";
import { JsonView } from "../json-view";
import { Modal } from "../modal";
import { ErrorState } from "../page-states";
import type { PackageTool } from "../package-detail/package-tool-catalog";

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
  /** Whether the tool waits for a review the reader may open: its row opens it. */
  reviewable: (name: string) => boolean;
  /** Opens the review dialog on the tool. */
  openReview: (name: string) => void;
}

const NO_CONTROLS: ToolPolicyControls = {
  rowActions: () => [],
  isBusy: () => false,
  listActions: [],
  extraRows: [],
  reviewable: () => false,
  openReview: () => {},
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

/**
 * The section's structure: the banner, the notice counting the tools that wait (with the way into
 * their review), the table `children` draws with the controls, then the review dialog.
 */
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
  // review, whose definition sits beside the button, and unblocking do not.
  // The target outlives the dialog's close, so its title keeps the name while it fades out.
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // The review shown (`reviewKey`), followed by identity so a queue that moves under it (a refetch,
  // a decision taken elsewhere) never swaps the definition under the reader; `null`: closed.
  const [reviewing, setReviewing] = useState<string | null>(null);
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
  // now: it grants nothing more, so it lives on the row (approving one to grant it sits in its review).
  const pinnable = (name: string, held: ReadonlySet<string>): Approval[] =>
    usable.has(name) && !held.has(name)
      ? (decided?.listed ?? [])
          .filter((listed) => listed.name === name && listed.definition !== null)
          .map((listed) => ({ name, fingerprint: listed.fingerprint }))
      : [];
  const declarable = new Set(declaration ? declarableTools(tools) : []);
  const toDeclare = [...declarable].filter((name) => !declaration?.declared.has(name));
  const reviewable = (name: string) => items.some((item) => item.name === name);
  const openReview = (name: string) => {
    const item = items.find((candidate) => candidate.name === name);
    if (item) setReviewing(reviewKey(item));
  };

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
    // The row's click opens the same review: the menu names it, as every deed of a row.
    {
      id: "review",
      label: t("integrationTools.policy.review.open"),
      icon: ScanSearch,
      hidden: !reviewable(name),
      onSelect: () => openReview(name),
      testId: `tool-review-open-${name}`,
    },
    {
      id: "declare",
      label: t("integrationTools.policy.declare.button"),
      icon: FilePlus2,
      hidden: !declaration || !declarable.has(name) || declaration.declared.has(name),
      onSelect: () => declaration?.declare([name]),
      testId: `tool-declare-${name}`,
    },
    // Approving to grant lives in the review only, beside the definition it makes callable.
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
    listActions: [
      ...(review && approvable.length > 1
        ? [
            {
              id: "approve-all",
              label: t("integrationTools.policy.approveAll"),
              icon: CheckCheck,
              disabled: approvable.some((item) => busy(item.name)),
              onSelect: () =>
                ask({ level: "space", action: "approve", name: "", items: approvable }),
              testId: "tool-approve-all",
            },
          ]
        : []),
      ...(declaration && toDeclare.length > 0
        ? [
            {
              id: "declare-all",
              label: t("integrationTools.policy.declare.all"),
              icon: ListPlus,
              onSelect: () => declaration.declare(toDeclare),
              testId: "tool-declare-all",
            },
          ]
        : []),
    ],
    extraRows: [...blocked]
      .filter((name) => !inCatalog.has(name))
      .map((name) => ({
        name,
        status: "blocked" as const,
        block_level: orgBlocked.has(name) ? ("organization" as const) : ("space" as const),
      })),
    reviewable,
    openReview,
  };
  const keys = confirmKeys(confirm ?? { level: "space", action: "block", name: "" });
  const current = items.find((item) => reviewKey(item) === reviewing) ?? null;
  const currentAt = current ? items.indexOf(current) : -1;
  const goTo = (at: number) => {
    const item = items[at];
    return item ? () => setReviewing(reviewKey(item)) : undefined;
  };
  // A decision on the review shown moves on to the next one waiting, or closes the dialog.
  const afterDecision = (key: string) => setReviewing(reviewAfter(items, key));

  return (
    <div className="flex flex-col gap-4" data-testid="integration-tool-policy">
      {banner}
      {decides && !policy && error ? <ErrorState error={error} /> : null}
      {items.length > 0 && (
        <Alert
          variant="warning"
          role="note"
          data-testid="tool-review-notice"
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={goTo(0)}
              data-testid="tool-review-start"
            >
              {t("integrationTools.policy.review.start")}
            </Button>
          }
        >
          <AlertTitle>
            {t("integrationTools.policy.review.notice", { count: items.length })}
          </AlertTitle>
          <AlertDescription>{t("integrationTools.policy.review.description")}</AlertDescription>
        </Alert>
      )}
      {children(controls)}

      {current && (
        <Modal
          onClose={() => setReviewing(null)}
          title={t("integrationTools.policy.review.dialogTitle", { name: current.name })}
          description={
            items.length > 1
              ? t("integrationTools.policy.review.position", {
                  index: currentAt + 1,
                  count: items.length,
                })
              : undefined
          }
          className="sm:max-w-3xl"
          actions={
            <ToolReviewActions
              item={current}
              governed={orgApproved.has(current.name)}
              review={review}
              organization={organization}
              space={space}
              busy={busy(current.name)}
              onApprove={(item) => space.approve([item], () => afterDecision(reviewKey(current)))}
              onAsk={ask}
              nav={
                items.length > 1
                  ? { previous: goTo(currentAt - 1), next: goTo(currentAt + 1) }
                  : undefined
              }
            />
          }
        >
          {/* A new definition is a new reading: its own state, and the focus back on it. */}
          <ToolReviewBody
            key={reviewKey(current)}
            item={current}
            governed={orgApproved.has(current.name)}
            organization={!!organization}
          />
        </Modal>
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
          const close = () => {
            setConfirmOpen(false);
            // A decision on the tool under review moves the queue on, as an approval does.
            if (confirm.name === "") setReviewing(null);
            else if (current?.name === confirm.name) afterDecision(reviewKey(current));
          };
          if (confirm.action === "approve") return writes?.approve(confirm.items, close);
          if (confirm.action === "block") return writes?.block(confirm.name, close);
          return writes?.revoke(confirm.name, close);
        }}
      />
    </div>
  );
}

/**
 * The review's decisions, in the dialog's footer: moving through the queue on the left, blocking
 * and approving (for the space, for the organization) on the right.
 */
export function ToolReviewActions({
  item,
  governed,
  review,
  organization,
  space,
  busy,
  onApprove,
  onAsk,
  nav,
}: {
  item: ReviewItem;
  /** The organization approved the tool: only it approves the new definition. */
  governed: boolean;
  review: boolean;
  organization?: ToolPolicyWrites;
  space: ToolPolicyWrites;
  busy: boolean;
  onApprove: (item: Approval) => void;
  onAsk: (confirm: Confirm) => void;
  nav?: { previous?: () => void; next?: () => void };
}) {
  const { t } = useTranslation("agents");
  const { fingerprint } = item;
  return (
    // The footer's grammar (`DialogFooter`): stacked on a phone, the main decision on top; one
    // row from `sm` up, the queue's arrows on the left.
    <div className="flex w-full flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
      {nav && (
        <div className="flex justify-between gap-1 sm:mr-auto sm:justify-start">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={!nav.previous}
            onClick={nav.previous}
            aria-label={t("integrationTools.policy.review.previous")}
          >
            <ChevronLeft />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={!nav.next}
            onClick={nav.next}
            aria-label={t("integrationTools.policy.review.next")}
          >
            <ChevronRight />
          </Button>
        </div>
      )}
      {review && (
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          aria-label={t("integrationTools.policy.aria.block", { name: item.name })}
          onClick={() => onAsk({ level: "space", action: "block", name: item.name })}
        >
          {space.isPending("block", item.name) && <Spinner />}
          {t("integrationTools.policy.block")}
        </Button>
      )}
      {organization && fingerprint !== null && (
        <Button
          type="button"
          variant={governed || !review ? "default" : "outline"}
          disabled={busy}
          aria-label={t("integrationTools.policy.aria.orgApprove", { name: item.name })}
          onClick={() =>
            onAsk({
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
      {review && fingerprint !== null && !governed && (
        <Button
          type="button"
          disabled={busy}
          aria-label={t("integrationTools.policy.aria.approve", { name: item.name })}
          onClick={() => onApprove({ name: item.name, fingerprint })}
        >
          {space.isPending("approve", item.name) && <Spinner />}
          {t("integrationTools.policy.approve")}
        </Button>
      )}
    </div>
  );
}

/**
 * What a review shows: why the tool waits, what the server says of it, what an approval covers,
 * and the definition (as a diff against the approved one when it replaces it).
 */
export function ToolReviewBody({
  item,
  governed,
  organization,
}: {
  item: ReviewItem;
  governed: boolean;
  /** The reader decides for the organization. */
  organization: boolean;
}) {
  const { t } = useTranslation("agents");
  // Focused on mount, which a new definition is (keyed by the caller): a decision's button never
  // stays armed on the next tool, so no second press approves a definition nobody read.
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => body.current?.focus({ preventScroll: true }), []);
  return (
    <div
      ref={body}
      className="flex min-w-0 flex-col gap-4 outline-none"
      tabIndex={-1}
      data-testid={`tool-review-${item.name}`}
    >
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        <Badge variant="warning" className="font-normal">
          {item.approved
            ? t("integrationTools.policy.review.changed")
            : t("integrationTools.policy.review.new")}
        </Badge>
        {/* The server's own claims about itself: labelled as such, never a verdict. */}
        {item.hints.readOnly && (
          <Badge variant="secondary" className="font-normal">
            {t("integrationTools.policy.review.hint.readOnly")}
          </Badge>
        )}
        {item.hints.destructive && (
          <Badge variant="failed" className="font-normal">
            {t("integrationTools.policy.review.hint.destructive")}
          </Badge>
        )}
      </div>
      {item.description && (
        <p className="text-muted-foreground text-sm break-words whitespace-pre-line">
          {item.description}
        </p>
      )}
      {governed && !organization && (
        <p
          className="text-muted-foreground text-sm"
          data-testid={`tool-review-organization-${item.name}`}
        >
          {t("integrationTools.policy.review.organizationDecides")}
        </p>
      )}
      {item.fingerprint !== null && (
        <Alert variant="info" size="sm" role="note" data-testid="tool-review-scope">
          <AlertDescription>{t("integrationTools.policy.review.scope")}</AlertDescription>
        </Alert>
      )}
      <DefinitionView item={item} />
    </div>
  );
}

/** The listed definition: as a diff against the approved one when this replaces it, as is otherwise. */
function DefinitionView({ item }: { item: ReviewItem }) {
  const { t } = useTranslation("agents");
  if (item.fingerprint === null) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("integrationTools.policy.review.notListed")}
      </p>
    );
  }
  const current = item.definition;
  const previous = item.approved?.definition ?? null;
  return (
    <section className="flex min-w-0 flex-col gap-2" data-testid={`tool-definition-${item.name}`}>
      <h3 className="text-muted-foreground text-xs font-medium">
        {previous !== null && current !== null
          ? t("integrationTools.policy.review.compareTitle")
          : t("integrationTools.policy.review.definition")}
      </h3>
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
    </section>
  );
}
