// SPDX-License-Identifier: Apache-2.0

/**
 * The review queue: the tools waiting for the organization's decision on the left, the one read on
 * the right (what changed since its approval, its parameters, its scopes, its raw definition), and
 * the decision under it: block, later, or approve and go on. A, B, J and K decide and move while
 * the dialog holds the focus, never while typing. The queue is the one read when it opened: a
 * decided tool stays listed, marked, until the queue closes; it closes on its own, with a toast,
 * once every tool is decided.
 */

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Ban, Check } from "lucide-react";
import { asRecord } from "@appstrate/core/safe-json";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Spinner } from "@appstrate/ui/components/spinner";
import { cn } from "@appstrate/ui/cn";
import type { OrgToolPolicyWrites } from "../../hooks/use-integrations";
import { formatDateField } from "../../lib/format-date";
import { reviewKey, type ReviewItem } from "../../lib/integration-tool-policy";
import {
  definitionDescription,
  nextUndecided,
  paramRows,
  reviewShortcut,
  toolKind,
  type ParamRow,
  type QueueDecision,
} from "../../lib/org-tool-governance";
import { stableJson } from "../../lib/stable-json";
import { DraftDiffView } from "../draft-diff-view";
import { JsonView } from "../json-view";
import { Modal } from "../modal";
import { TOOL_KIND_LABEL, type ToolTableRow } from "./tool-labels";

/** What the server says of the tool, as a pill: its own claim, never a verdict. */
const KIND_HINT = {
  read: "integrationTools.review.hint.read",
  write: "integrationTools.review.hint.write",
  destructive: "integrationTools.review.hint.destructive",
} as const;

/** Whether the server annotated the tool at all (`readOnlyHint` or `destructiveHint` as booleans). */
function annotated(definition: ReviewItem["definition"]): boolean {
  const annotations = asRecord(asRecord(definition).annotations);
  return (
    typeof annotations.readOnlyHint === "boolean" ||
    typeof annotations.destructiveHint === "boolean"
  );
}

const CHANGE_MARK: Record<NonNullable<ParamRow["change"]>, string> = {
  added: "+",
  changed: "~",
  removed: "−",
};

const CHANGE_LABEL: Record<NonNullable<ParamRow["change"]>, string> = {
  added: "integrationTools.review.param.added",
  changed: "integrationTools.review.param.changed",
  removed: "integrationTools.review.param.removed",
};

const CHANGE_TONE: Record<NonNullable<ParamRow["change"]>, string> = {
  added: "bg-success/10",
  changed: "bg-warning/10",
  removed: "bg-destructive/10 line-through",
};

/** The description: as removed and added lines when it changed since the approval. */
function DescriptionDiff({ item }: { item: ReviewItem }) {
  const { t } = useTranslation("agents");
  const current = definitionDescription(item.definition) ?? item.description;
  const previous = item.approved ? definitionDescription(item.approved.definition) : null;
  if (item.approved && previous !== current) {
    return (
      <div
        className="flex flex-col gap-1 text-sm"
        data-testid={`tool-review-description-diff-${item.name}`}
      >
        {previous !== null && (
          <p className="bg-destructive/10 rounded px-2 py-1 break-words whitespace-pre-line line-through">
            <span className="sr-only">{t("integrationTools.review.removedLine")}</span>
            {previous}
          </p>
        )}
        {current !== null && (
          <p className="bg-success/10 rounded px-2 py-1 break-words whitespace-pre-line">
            <span className="sr-only">{t("integrationTools.review.addedLine")}</span>
            {current}
          </p>
        )}
      </div>
    );
  }
  return current !== null ? (
    <p className="text-sm break-words whitespace-pre-line">{current}</p>
  ) : (
    <p className="text-muted-foreground text-sm">{t("integrationTools.review.noDescription")}</p>
  );
}

/** The parameters, from the input schema, marked against the approved definition. */
function ParamsTable({ item }: { item: ReviewItem }) {
  const { t } = useTranslation("agents");
  const rows = paramRows(item.definition, item.approved?.definition);
  if (rows.length === 0) {
    return <p className="text-muted-foreground text-sm">{t("integrationTools.review.noParams")}</p>;
  }
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-sm" data-testid={`tool-review-params-${item.name}`}>
        <thead className="bg-muted/40 text-muted-foreground text-left text-xs">
          <tr>
            <th scope="col" className="w-6 px-2 py-1.5">
              <span className="sr-only">{t("integrationTools.review.param.change")}</span>
            </th>
            <th scope="col" className="px-2 py-1.5 font-medium">
              {t("integrationTools.review.param.name")}
            </th>
            <th scope="col" className="px-2 py-1.5 font-medium">
              {t("integrationTools.review.param.type")}
            </th>
            <th scope="col" className="px-2 py-1.5 font-medium">
              {t("integrationTools.review.param.required")}
            </th>
            <th scope="col" className="px-2 py-1.5 font-medium">
              {t("integrationTools.review.param.description")}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((param) => (
            <tr
              key={`${param.change ?? "same"}:${param.name}`}
              className={param.change ? CHANGE_TONE[param.change] : undefined}
              data-testid={`tool-review-param-${param.name}`}
              data-change={param.change ?? undefined}
            >
              <td className="px-2 py-1.5 text-center font-mono" aria-hidden={!param.change}>
                {param.change && (
                  <>
                    <span aria-hidden="true">{CHANGE_MARK[param.change]}</span>
                    <span className="sr-only">{t(CHANGE_LABEL[param.change])}</span>
                  </>
                )}
              </td>
              <td className="px-2 py-1.5 font-mono break-all">{param.name}</td>
              <td className="text-muted-foreground px-2 py-1.5 font-mono">{param.type}</td>
              <td className="px-2 py-1.5">
                {param.required
                  ? t("integrationTools.review.param.yes")
                  : t("integrationTools.review.param.no")}
              </td>
              <td className="text-muted-foreground px-2 py-1.5 break-words">{param.description}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The raw definition, folded: as a diff against the approved one when it replaces it. */
function RawDefinition({ item }: { item: ReviewItem }) {
  const { t } = useTranslation("agents");
  if (item.definition === null) return null;
  const previous = item.approved?.definition ?? null;
  return (
    <details className="group rounded-md border" data-testid={`tool-definition-${item.name}`}>
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium select-none">
        {t("integrationTools.review.raw")}
      </summary>
      <div className="border-t p-2">
        {previous !== null ? (
          <DraftDiffView
            language="json"
            original={stableJson(previous, 2) ?? ""}
            modified={stableJson(item.definition, 2) ?? ""}
            originalLabel={t("integrationTools.review.approvedDefinition")}
            modifiedLabel={t("integrationTools.review.currentDefinition")}
          />
        ) : (
          <JsonView data={item.definition} />
        )}
      </div>
    </details>
  );
}

/**
 * What the queue shows of one tool: its state and what the server says of it, when it was approved,
 * its description and parameters (marked against the approved definition), its scopes, its raw
 * definition.
 */
export function ToolReviewDetail({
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
  const kind = toolKind(item.definition);
  const approvedBy = item.approved?.approved_by ? nameOf(item.approved.approved_by) : null;
  const scopes = Object.entries(row?.permissions ?? {}).flatMap(([auth, list]) =>
    list.map((scope) => ({ auth, scope })),
  );
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid={`tool-review-${item.name}`}>
      <div className="flex flex-col gap-2">
        <h3 className="font-mono text-base font-medium break-all">{item.name}</h3>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="warning" className="font-normal">
            {t(item.approved ? "integrationTools.status.changed" : "integrationTools.status.new")}
          </Badge>
          <Badge variant={kind === "read" ? "secondary" : "failed"} className="font-normal">
            {annotated(item.definition)
              ? t(KIND_HINT[kind])
              : t("integrationTools.review.hint.none")}
          </Badge>
        </div>
        {item.approved && (
          <p
            className="text-muted-foreground text-xs"
            data-testid={`tool-review-approved-${item.name}`}
          >
            {approvedBy
              ? t("integrationTools.review.approvedBy", {
                  date: formatDateField(item.approved.approved_at, "date"),
                  name: approvedBy,
                })
              : t("integrationTools.review.approvedAutomatically", {
                  date: formatDateField(item.approved.approved_at, "date"),
                })}
          </p>
        )}
      </div>
      {item.fingerprint === null ? (
        <p className="text-muted-foreground text-sm">{t("integrationTools.review.notListed")}</p>
      ) : item.definition === null ? (
        <p className="text-muted-foreground text-sm">
          {t("integrationTools.review.definitionTooLarge")}
        </p>
      ) : (
        <>
          <section className="flex flex-col gap-1.5">
            <h4 className="text-muted-foreground text-xs font-medium">
              {t("integrationTools.review.description")}
            </h4>
            <DescriptionDiff item={item} />
          </section>
          <section className="flex flex-col gap-1.5">
            <h4 className="text-muted-foreground text-xs font-medium">
              {t("integrationTools.review.params")}
            </h4>
            <ParamsTable item={item} />
          </section>
        </>
      )}
      {scoped && (
        <section className="flex flex-col gap-1.5">
          <h4 className="text-muted-foreground text-xs font-medium">
            {t("integrationTools.columns.scopes")}
          </h4>
          {scopes.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {scopes.map(({ auth, scope }) => (
                <Badge
                  key={`${auth}:${scope}`}
                  variant="secondary"
                  className="font-mono font-normal"
                  title={`${auth}: ${scope}`}
                >
                  {scope}
                </Badge>
              ))}
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">{t("integrationTools.review.noScopes")}</p>
          )}
        </section>
      )}
      <RawDefinition item={item} />
    </div>
  );
}

/** The left pane: every tool of the queue, the one read marked current, the decided ones marked. */
export function ToolReviewList({
  items,
  current,
  decided,
  onSelect,
}: {
  items: readonly ReviewItem[];
  current: string;
  decided: ReadonlyMap<string, QueueDecision>;
  onSelect: (key: string) => void;
}) {
  const { t } = useTranslation("agents");
  return (
    <ul className="flex flex-col gap-1" data-testid="tool-review-list">
      {items.map((item) => {
        const key = reviewKey(item);
        const decision = decided.get(key);
        const isCurrent = key === current;
        return (
          <li key={key}>
            <button
              type="button"
              aria-current={isCurrent ? "true" : undefined}
              onClick={() => onSelect(key)}
              className={cn(
                "hover:bg-muted/60 flex w-full flex-col items-start gap-1 rounded-md px-2 py-1.5 text-left",
                isCurrent && "bg-muted",
              )}
              data-testid={`tool-review-item-${item.name}`}
            >
              <span className="w-full truncate font-mono text-sm" title={item.name}>
                {item.name}
              </span>
              <span className="flex flex-wrap items-center gap-1">
                {decision ? (
                  <Badge
                    variant={decision === "approved" ? "success" : "failed"}
                    className="font-normal"
                  >
                    {t(
                      decision === "approved"
                        ? "integrationTools.review.decided.approved"
                        : "integrationTools.review.decided.blocked",
                    )}
                  </Badge>
                ) : (
                  <Badge variant="warning" className="font-normal">
                    {t(
                      item.approved
                        ? "integrationTools.status.changed"
                        : "integrationTools.status.new",
                    )}
                  </Badge>
                )}
                <span className="text-muted-foreground text-xs">
                  {t(TOOL_KIND_LABEL[toolKind(item.definition)])}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function ToolReviewQueue({
  items,
  start,
  rows,
  scoped,
  writes,
  nameOf,
  onClose,
}: {
  /** The queue as it stood when it opened. */
  items: readonly ReviewItem[];
  /** The key of the tool it opens on. */
  start: string;
  rows: ReadonlyMap<string, ToolTableRow>;
  /** The integration has an OAuth auth: each tool's scopes are shown. */
  scoped: boolean;
  writes: OrgToolPolicyWrites;
  nameOf: (userId: string) => string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation("agents");
  const [current, setCurrent] = useState(start);
  const [decided, setDecided] = useState<ReadonlyMap<string, QueueDecision>>(() => new Map());
  const detail = useRef<HTMLDivElement>(null);
  // A new tool is a new reading: the focus goes to it, so no button stays armed on the next one.
  useEffect(() => detail.current?.focus({ preventScroll: true }), [current]);

  const at = items.findIndex((item) => reviewKey(item) === current);
  const item = items[at];
  if (!item) return null;
  const decision = decided.get(current);
  const busy = writes.isBusy(item.name);

  const record = (kind: QueueDecision, keys: readonly string[]) => {
    const next = new Map(decided);
    for (const key of keys) next.set(key, kind);
    setDecided(next);
    const following = nextUndecided(items, next, current);
    if (following === null) {
      toast.success(t("integrationTools.review.done"));
      onClose();
    } else {
      setCurrent(following);
    }
  };
  const approve = () => {
    if (decision || busy || item.fingerprint === null) return;
    const fingerprint = item.fingerprint;
    writes.approve([{ name: item.name, fingerprint }], () => record("approved", [current]));
  };
  const block = () => {
    if (decision || busy) return;
    // A block holds whatever the definition: every waiting definition of the tool is decided.
    const keys = items.filter((other) => other.name === item.name).map(reviewKey);
    writes.block(item.name, () => record("blocked", keys));
  };
  const later = () => {
    const following = nextUndecided(items, decided, current);
    if (following !== null) setCurrent(following);
  };
  const move = (step: number) => {
    const target = items[at + step];
    if (target) setCurrent(reviewKey(target));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const shortcut = reviewShortcut({
      key: event.key,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      target: event.target as HTMLElement,
    });
    if (!shortcut) return;
    event.preventDefault();
    if (shortcut === "approve") approve();
    else if (shortcut === "block") block();
    else move(shortcut === "next" ? 1 : -1);
  };

  return (
    <Modal
      onClose={onClose}
      title={t("integrationTools.review.title")}
      description={t("integrationTools.review.position", { index: at + 1, count: items.length })}
      className="sm:max-w-5xl"
    >
      <div
        onKeyDown={onKeyDown}
        className="flex min-h-0 flex-col gap-4"
        data-testid="tool-review-queue"
      >
        <div className="grid min-h-0 gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
          <nav
            aria-label={t("integrationTools.review.listLabel")}
            className="flex max-h-48 flex-col gap-2 overflow-y-auto md:max-h-[60vh]"
          >
            <ToolReviewList
              items={items}
              current={current}
              decided={decided}
              onSelect={setCurrent}
            />
            <p
              className="text-muted-foreground hidden px-2 text-xs md:block"
              data-testid="tool-review-shortcuts"
            >
              {t("integrationTools.review.shortcuts")}
            </p>
          </nav>
          <div
            ref={detail}
            tabIndex={-1}
            className="max-h-[60vh] min-w-0 overflow-y-auto outline-none"
          >
            <ToolReviewDetail
              item={item}
              row={rows.get(item.name)}
              scoped={scoped}
              nameOf={nameOf}
            />
          </div>
        </div>
        <div className="flex flex-col gap-3 border-t pt-3">
          {item.fingerprint !== null && (
            <p className="text-muted-foreground text-xs" data-testid="tool-review-scope">
              {t("integrationTools.review.scope")}
            </p>
          )}
          <div className="flex w-full flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="text-destructive sm:mr-auto"
              disabled={!!decision || busy}
              onClick={block}
              aria-label={t("integrationTools.review.blockTool", { name: item.name })}
              data-testid="tool-review-block"
            >
              {writes.isPending("block", item.name) ? <Spinner /> : <Ban />}
              {t("integrationTools.review.block")}
            </Button>
            <Button type="button" variant="ghost" onClick={later} data-testid="tool-review-later">
              {t("integrationTools.review.later")}
            </Button>
            <Button
              type="button"
              disabled={!!decision || busy || item.fingerprint === null}
              onClick={approve}
              aria-label={t("integrationTools.review.approveTool", { name: item.name })}
              data-testid="tool-review-approve"
            >
              {writes.isPending("approve", item.name) ? <Spinner /> : <Check />}
              {t("integrationTools.review.approve")}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
