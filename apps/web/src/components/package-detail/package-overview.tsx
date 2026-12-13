// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { FileCode, FolderOpen, Layers } from "lucide-react";
import { DetailSectionCard } from "../detail-section-card";
import { Markdown } from "../markdown";
import { skillBody } from "../../lib/skill-frontmatter";

/**
 * A skill's instructions, usage and files, on its sheet's Aperçu. What it is (description,
 * version, origin, manifest metadata) is the sheet's header and « À propos ». Whether a space runs
 * it is said by the placements the Aperçu lists, each opening the skill's Studio page there.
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
  /**
   * The agents of the organization that declare the package, over every space (the library row's
   * `used_by_agents`, the count a deletion is refused on): « Utilisé par » lists those the reader
   * can open and says how many it cannot.
   */
  agentCount: number;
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
          <p className="text-2xl font-semibold tabular-nums">{agentCount}</p>
          <p className="text-muted-foreground mt-1 text-sm">
            {t("packageOverview.agents", { count: agentCount })}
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
