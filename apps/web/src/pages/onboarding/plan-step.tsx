// SPDX-License-Identifier: Apache-2.0

import { useEffect } from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { OnboardingLayout, useOnboardingNav } from "../../components/onboarding-layout";
import { useCurrentOrgId } from "../../hooks/use-scope";
import { onboardingPath } from "../../lib/addresses";
import { useAppConfig } from "../../hooks/use-app-config";
import { useBilling, useCheckout, type CheckoutPlanId } from "../../hooks/use-billing";
import { PlanGrid } from "../../components/plan-card";
import { TextSkeleton } from "../../components/loading-skeletons";

export function OnboardingPlanStep() {
  const { t } = useTranslation(["settings", "common"]);
  const navigate = useNavigate();
  const orgId = useCurrentOrgId();
  const { features } = useAppConfig();
  const { nextRoute } = useOnboardingNav("plan");

  // Skip this step in OSS mode (no billing)
  useEffect(() => {
    if (!features.billing && nextRoute) {
      navigate(nextRoute, { replace: true });
    }
  }, [features.billing, navigate, nextRoute]);

  const { data: billing, isLoading } = useBilling({ enabled: !!orgId && features.billing });
  const checkoutMutation = useCheckout();

  const goNext = () => nextRoute && navigate(nextRoute);

  const currentPlanId = billing?.plan.id ?? "free";
  const handleSelectPlan = (planId: CheckoutPlanId) => {
    checkoutMutation.mutate(
      // Stripe keeps the return address: it names the organization by id, which a rename keeps.
      { body: { plan_id: planId, return_url: orgId ? onboardingPath(orgId, "plan") : "/" } },
      {
        onSuccess: ({ url }) => {
          window.location.href = url;
        },
      },
    );
  };

  if (!orgId)
    return (
      <OnboardingLayout
        step="plan"
        title={t("onboarding.planTitle")}
        subtitle={t("onboarding.planSubtitle")}
      >
        <TextSkeleton lines={5} className="py-4" />
      </OnboardingLayout>
    );

  return (
    <OnboardingLayout
      step="plan"
      title={t("onboarding.planTitle")}
      subtitle={t("onboarding.planSubtitle")}
      onNext={goNext}
    >
      {isLoading ? (
        <TextSkeleton lines={5} className="py-4" />
      ) : (
        <PlanGrid
          plans={billing?.plans ?? []}
          currentPlanId={currentPlanId}
          upgrades={billing?.upgrades.map((u) => u.id)}
          disabled={checkoutMutation.isPending}
          onSelect={handleSelectPlan}
        />
      )}
    </OnboardingLayout>
  );
}
