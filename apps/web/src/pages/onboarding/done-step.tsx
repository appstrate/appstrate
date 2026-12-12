// SPDX-License-Identifier: Apache-2.0

import { Card } from "@appstrate/ui/components/card";
import type { ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  OnboardingLayout,
  useOnboardingOrgId,
  useOnboardingNav,
} from "../../components/onboarding-layout";
import { useOrg, useOrgDetail } from "../../hooks/use-org";
import { useOrgSlug } from "../../hooks/use-scope";
import { orgHomePath } from "../../lib/addresses";
import { useAppConfig } from "../../hooks/use-app-config";
import { useModels } from "../../hooks/use-models";
import { useBilling } from "../../hooks/use-billing";
import { ModelUnavailableBadge } from "../../components/model-availability-badge";
import { CheckCircle2 } from "lucide-react";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { TextSkeleton } from "../../components/loading-skeletons";

export function OnboardingDoneStep() {
  const { t } = useTranslation(["settings", "common"]);
  const navigate = useNavigate();
  const orgId = useOnboardingOrgId();
  const slug = useOrgSlug();
  const { currentOrg } = useOrg();
  const { features } = useAppConfig();
  const { prevRoute } = useOnboardingNav("done");

  const { data: models, isLoading: modelsLoading } = useModels();
  const { data: billing, isLoading: billingLoading } = useBilling({
    enabled: features.billing && !!orgId,
  });
  const { data: orgData, isLoading: orgLoading } = useOrgDetail();

  const defaultModel = models?.find((m) => m.is_default);
  // A default whose credential is dead is not a completed step — it is named
  // and marked (recap surface), but it doesn't get the green check.
  const modelReady = !!defaultModel && !defaultModel.needs_reconnection;
  const invitationCount = orgData?.invitations?.length ?? 0;

  if (!orgId)
    return (
      <OnboardingLayout
        step="done"
        title={t("onboarding.doneTitle")}
        subtitle={t("onboarding.doneSubtitle")}
      >
        <TextSkeleton lines={4} className="py-4" />
      </OnboardingLayout>
    );

  return (
    <OnboardingLayout
      step="done"
      title={t("onboarding.doneTitle")}
      subtitle={t("onboarding.doneSubtitle")}
      onBack={prevRoute ? () => navigate(prevRoute) : undefined}
      onNext={() => navigate(slug ? orgHomePath(slug) : "/")}
      nextLabel={t("onboarding.goToDashboard")}
    >
      <div className="flex flex-col gap-4">
        <SummaryCard title={t("source.org")} value={currentOrg?.name} done />

        {/* The plan slot is held while billing loads so the cards below do not drop. */}
        {features.billing && (billing || billingLoading) && (
          <SummaryCard
            title={t("onboarding.summaryPlan")}
            value={billing?.plan.name}
            done={!!billing}
          />
        )}

        <SummaryCard
          title={t("onboarding.summaryModel")}
          value={
            modelsLoading
              ? undefined
              : defaultModel
                ? defaultModel.label
                : t("onboarding.summaryModelNone")
          }
          done={modelReady}
          aside={defaultModel?.needs_reconnection && <ModelUnavailableBadge className="shrink-0" />}
        />

        <SummaryCard
          title={t("onboarding.summaryMembers")}
          value={
            orgLoading
              ? undefined
              : invitationCount > 0
                ? t("onboarding.summaryMembersCount", { count: invitationCount })
                : t("onboarding.summaryMembersNone")
          }
          done={invitationCount > 0}
        />
      </div>
    </OnboardingLayout>
  );
}

/** One recap line: green check once the step is done, a muted one while it is not. An undefined `value` is a read on its way. */
function SummaryCard({
  title,
  value,
  done,
  aside,
}: {
  title: string;
  value: ReactNode | undefined;
  done: boolean;
  aside?: ReactNode;
}) {
  return (
    <Card className="p-4">
      <div className="flex items-center gap-3">
        <CheckCircle2
          size={20}
          className={done ? "text-success shrink-0" : "text-muted-foreground shrink-0"}
        />
        <div className="flex-1">
          <h3 className="text-sm font-semibold">{title}</h3>
          {value === undefined ? (
            <Skeleton className="mt-1 h-4 w-32" />
          ) : (
            <span className="text-muted-foreground text-sm">{value}</span>
          )}
        </div>
        {aside}
      </div>
    </Card>
  );
}
