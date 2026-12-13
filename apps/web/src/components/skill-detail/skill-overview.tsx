// SPDX-License-Identifier: Apache-2.0

import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FileText, Share2 } from "lucide-react";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { DetailSectionCard } from "../detail-section-card";
import { OperationalStat } from "../operational-stat";
import { SkeletonLine } from "../skeleton-line";
import {
  AvailabilityCard,
  AvailabilityCardSkeleton,
  AvailabilityNote,
} from "../package-detail/availability-card";
import { PackageUsage } from "../package-detail/package-usage";
import { useDefinitionSheetLink } from "../package-detail/use-definition-sheet-link";

/**
 * A skill's Aperçu (spec §6.3), its page's one tab: what it is, read-only, with the way to its
 * sheet where it is edited; whether the space runs it and what that means (offered to the space's
 * chat and MCP clients); the agents here that declare it. Everything else about a skill is the
 * organization's, on its sheet.
 */
export function SkillOverview({
  packageId,
  detail,
}: {
  packageId: string;
  detail: OrgPackageItemDetail;
}) {
  const { t } = useTranslation("agents");
  const spanning = useSpansSpaces();
  const sheetLink = useDefinitionSheetLink(packageId);
  return (
    <div className="flex flex-col gap-8">
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <DetailSectionCard
          title={t("detail.overview.definition")}
          icon={FileText}
          bodyClassName="p-0"
          headerAction={sheetLink.headerAction}
        >
          <dl className="divide-y">
            <OperationalStat
              size="sm"
              label={t("detail.overview.description")}
              value={
                detail.description || (
                  <span className="text-muted-foreground">
                    {t("detail.overview.noDescription")}
                  </span>
                )
              }
            />
          </dl>
          {sheetLink.refusal}
        </DetailSectionCard>
        {spanning ? (
          <ActiveSpacesCard spaceIds={detail.space_ids} />
        ) : (
          detail.availability && (
            <AvailabilityCard
              type="skill"
              packageId={packageId}
              availability={detail.availability}
              note={
                <>
                  <p>
                    {t(
                      detail.availability.state === "active"
                        ? "skillPage.availability.served"
                        : "skillPage.availability.notServed",
                    )}
                  </p>
                  <p>{t("skillPage.availability.runs")}</p>
                </>
              }
            />
          )
        )}
      </div>
      <AgentsSection>
        <PackageUsage agentIds={detail.agents.map((agent) => agent.id)} />
      </AgentsSection>
    </div>
  );
}

/** « Tous les espaces »: the spaces the skill is active in, each serving it to its chat and MCP clients. */
function ActiveSpacesCard({ spaceIds }: { spaceIds: readonly string[] }) {
  const { t } = useTranslation(["settings", "agents"]);
  const labelOf = useSpaceLabelOf();
  const names = spaceIds.flatMap((id) => labelOf(id) ?? []);
  return (
    <DetailSectionCard title={t("packages.availability.title")} icon={Share2} bodyClassName="p-0">
      <dl className="divide-y">
        <OperationalStat
          size="sm"
          label={t("agents:skillPage.availability.activeIn")}
          value={
            names.length > 0 ? (
              names.join(", ")
            ) : (
              <span className="text-muted-foreground">
                {t("agents:skillPage.availability.activeNowhere")}
              </span>
            )
          }
        />
      </dl>
      <AvailabilityNote>
        {names.length > 0 && <p>{t("agents:skillPage.availability.servedAcross")}</p>}
        <p>{t("agents:skillPage.availability.runs")}</p>
      </AvailabilityNote>
    </DetailSectionCard>
  );
}

/** The agents declaring the skill, as the scope lists them: this space's, or every reached one's. */
function AgentsSection({ children }: { children: ReactNode }) {
  const { t } = useTranslation("agents");
  const spanning = useSpansSpaces();
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="min-w-0">
      <h2 id={titleId} className="mb-3 text-sm font-semibold">
        {t(spanning ? "skillPage.agents.titleAcross" : "skillPage.agents.title")}
      </h2>
      {children}
    </section>
  );
}

/**
 * {@link SkillOverview} while the skill loads (`PackageDetailSkeleton`): the same cards and
 * section, labels included, `usage` standing for the agents' list (its toolbar and table).
 */
export function SkillOverviewSkeleton({
  packageId,
  usage,
}: {
  packageId: string | undefined;
  usage: ReactNode;
}) {
  const { t } = useTranslation(["agents", "settings"]);
  const spanning = useSpansSpaces();
  const sheetLink = useDefinitionSheetLink(packageId);
  const note = (
    <>
      <SkeletonLine className="w-full text-sm" />
      <SkeletonLine className="w-2/3 text-sm" />
    </>
  );
  return (
    <div className="flex flex-col gap-8">
      <div className="grid items-start gap-6 lg:grid-cols-2">
        <DetailSectionCard
          title={t("detail.overview.definition")}
          icon={FileText}
          bodyClassName="p-0"
          headerAction={sheetLink.headerAction}
        >
          <dl className="divide-y">
            <OperationalStat
              size="sm"
              label={t("detail.overview.description")}
              value={<SkeletonLine className="w-32" />}
            />
          </dl>
          {sheetLink.refusal}
        </DetailSectionCard>
        {spanning ? (
          <DetailSectionCard
            title={t("settings:packages.availability.title")}
            icon={Share2}
            bodyClassName="p-0"
          >
            <dl className="divide-y">
              <OperationalStat
                size="sm"
                label={t("skillPage.availability.activeIn")}
                value={<SkeletonLine className="w-32" />}
              />
            </dl>
            <AvailabilityNote>{note}</AvailabilityNote>
          </DetailSectionCard>
        ) : (
          <AvailabilityCardSkeleton note={note} />
        )}
      </div>
      <AgentsSection>{usage}</AgentsSection>
    </div>
  );
}
