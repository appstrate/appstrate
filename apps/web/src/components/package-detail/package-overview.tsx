// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { FileCode, FolderOpen, Layers } from "lucide-react";
import { DetailSectionCard } from "../detail-section-card";
import { Markdown } from "../markdown";
import { skillBody } from "../../lib/skill-frontmatter";
import { SkeletonLine } from "../skeleton-line";

/**
 * A skill's instructions, usage and files, on its sheet's Aperçu. What it is (description,
 * version, origin, manifest metadata) is the sheet's header and « À propos ». A skill has no
 * Studio page: whether a space runs it is said by the placements the Aperçu lists.
 */
export function PackageOverview({
  content,
  historical,
  agentCount,
  onOpenFiles,
  onOpenUsage,
}: {
  content?: string | null;
  historical: boolean;
  /** The agents the « Utilisé par » tab lists; `undefined` while read, `null` when unknown. */
  agentCount: number | null | undefined;
  onOpenFiles: () => void;
  onOpenUsage: () => void;
}) {
  const { t } = useTranslation("agents");
  const instructions = content ? skillBody(content) : "";
  return (
    <div className="flex flex-col gap-6" data-testid="package-overview">
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <DetailSectionCard
          title={t("packageOverview.instructions")}
          icon={FileCode}
          headerAction={{ label: t("packageOverview.openInstructions"), onClick: onOpenFiles }}
        >
          {instructions.trim() ? (
            <div className="max-h-52 overflow-hidden">
              <Markdown inert className="text-sm [&_h1]:text-base [&_h2]:text-sm [&_h3]:text-sm">
                {instructions}
              </Markdown>
            </div>
          ) : (
            <p className="text-sm">{t("packageOverview.noInstructions")}</p>
          )}
          {content && (
            <p className="text-muted-foreground mt-3 text-xs">
              {t("packageOverview.instructionsHint")}
            </p>
          )}
        </DetailSectionCard>
        <DetailSectionCard
          title={t("run.infoUsage")}
          icon={Layers}
          headerAction={
            agentCount ? { label: t("packageOverview.openUsage"), onClick: onOpenUsage } : undefined
          }
        >
          <p className="text-2xl font-semibold tabular-nums">
            {agentCount === undefined ? <SkeletonLine className="w-10" /> : (agentCount ?? "—")}
          </p>
          <p className="text-muted-foreground mt-1 text-sm">
            {agentCount === null
              ? t("detail.overview.unknown")
              : t("packageOverview.agents", { count: agentCount ?? 0 })}
          </p>
          {historical && (
            <p className="text-muted-foreground mt-3 text-xs">{t("packageOverview.liveUsage")}</p>
          )}
        </DetailSectionCard>
        <DetailSectionCard
          title={t("detail.tabFiles")}
          icon={FolderOpen}
          headerAction={{ label: t("packageOverview.openFiles"), onClick: onOpenFiles }}
        >
          <p className="text-sm">{t("packageOverview.skillFiles")}</p>
        </DetailSectionCard>
      </div>
    </div>
  );
}
