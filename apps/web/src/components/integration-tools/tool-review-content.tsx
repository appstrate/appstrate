// SPDX-License-Identifier: Apache-2.0

/**
 * What a reviewer reads of one tool's definition before deciding: what changed since its approval,
 * its parameters, its scopes, its raw definition. Drawn by the review dialog and by the batch list.
 */

import { useTranslation } from "react-i18next";
import { formatDateField } from "../../lib/format-date";
import type { ReviewItem } from "../../lib/integration-tool-policy";
import { definitionDescription, paramRows, type ParamRow } from "../../lib/org-tool-governance";
import { stableJson } from "../../lib/stable-json";
import { DraftDiffView } from "../draft-diff-view";
import { JsonView } from "../json-view";
import { ScopeBadges } from "../package-detail/package-tool-catalog";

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
  const current = definitionDescription(item.definition);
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

/** When the definition this one replaces was approved, and by whom; nothing for a new tool. */
export function ToolApprovalLine({
  name,
  approved,
  nameOf,
}: Pick<ReviewItem, "name" | "approved"> & { nameOf: (userId: string) => string | null }) {
  const { t } = useTranslation("agents");
  if (!approved) return null;
  const by = approved.approved_by ? nameOf(approved.approved_by) : null;
  const date = formatDateField(approved.approved_at, "date");
  return (
    <p className="text-muted-foreground text-xs" data-testid={`tool-review-approved-${name}`}>
      {by
        ? t("integrationTools.review.approvedBy", { date, name: by })
        : t("integrationTools.review.approvedAutomatically", { date })}
    </p>
  );
}

/** The sections of one definition, stacked by the caller. */
export function ToolReviewContent({
  item,
  permissions,
  scoped,
}: {
  item: ReviewItem;
  permissions: Readonly<Record<string, readonly string[]>> | undefined;
  /** The integration has an OAuth auth: the tool's scopes are shown. */
  scoped: boolean;
}) {
  const { t } = useTranslation("agents");
  return (
    <>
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
          {Object.values(permissions ?? {}).some((list) => list.length > 0) ? (
            <div className="flex flex-wrap gap-1.5">
              <ScopeBadges permissions={permissions} namesAuth={false} />
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">{t("integrationTools.review.noScopes")}</p>
          )}
        </section>
      )}
      <RawDefinition item={item} />
    </>
  );
}
