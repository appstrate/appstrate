// SPDX-License-Identifier: Apache-2.0

import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { useOrg } from "../hooks/use-org";
import { useCurrentOrgId, useOrgSlug } from "../hooks/use-scope";
import {
  onboardingNeighbours,
  onboardingSteps,
  type OnboardingStepKey,
} from "../lib/onboarding-entry";
import { useTheme } from "../stores/theme-store";
import { useAppConfig } from "../hooks/use-app-config";
import { NavUser } from "./nav-user";
import { SkeletonLine } from "./skeleton-line";
import { ArrowLeft, ArrowRight } from "lucide-react";

type StepKey = OnboardingStepKey;

/** The onboarding steps, filtered by feature flags (`plan` only with billing, `@appstrate/module-billing`). */
function useOnboardingSteps(): readonly StepKey[] {
  const { features } = useAppConfig();
  return useMemo(() => onboardingSteps(!!features.billing), [features.billing]);
}

// eslint-disable-next-line react-refresh/only-export-components
export function useOnboardingNav(current: StepKey) {
  const steps = useOnboardingSteps();
  const org = useOrgSlug();
  const idx = steps.indexOf(current);
  return useMemo(() => {
    const here = onboardingNeighbours(steps, current, org);
    return {
      steps,
      index: idx,
      total: steps.length,
      nextRoute: here.next,
      prevRoute: here.prev,
      /** The step after this one in `slug`'s onboarding: the create step has no organization in its own address yet. */
      nextRouteIn: (slug: string) => onboardingNeighbours(steps, current, slug).next,
    };
  }, [steps, current, org, idx]);
}

/**
 * The id of the organization this step configures: the one its address names (`/o/<org>/onboarding/…`,
 * behind `OrgScopeGate`, so an unknown or foreign organization is the not-found screen and an
 * account with none reaches `OrgGate`'s redirect to the create step first).
 */
// eslint-disable-next-line react-refresh/only-export-components
export function useOnboardingOrgId(): string | null {
  return useCurrentOrgId();
}

interface OnboardingLayoutProps {
  step: StepKey;
  /** Omitted while the step is still reading what it will show: a skeleton stands for the heading. */
  title?: string;
  subtitle?: string;
  children: React.ReactNode;
  onNext?: () => void;
  onBack?: () => void;
  nextDisabled?: boolean;
  nextPending?: boolean;
  nextLabel?: string;
  /** False where the step moves on from its own content (a list of invitations): no Back/Next row. */
  nav?: boolean;
}

export function OnboardingLayout({
  step,
  title,
  subtitle,
  children,
  onNext,
  onBack,
  nextDisabled = false,
  nextPending = false,
  nextLabel,
  nav = true,
}: OnboardingLayoutProps) {
  const { t } = useTranslation(["settings", "common"]);
  const { resolvedTheme } = useTheme();
  const { orgs } = useOrg();
  const { steps, index: currentIndex, total: totalSteps } = useOnboardingNav(step);

  return (
    <div className="bg-background flex min-h-svh flex-col items-center justify-center gap-6 p-6 md:p-10">
      <div className="w-full max-w-lg">
        {/* The account cluster lets a user escape a half-finished onboarding; it sits outside
            the scrollable content so its dropdown is never clipped. */}
        <div className="mb-6 flex items-center justify-between gap-2">
          <img
            src={resolvedTheme === "dark" ? "/logo-dark.svg" : "/logo-light.svg"}
            alt="Appstrate"
            className="h-[34px] w-auto shrink-0"
          />
          <div className="flex min-w-0 items-center justify-end gap-1">
            {orgs.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                className="min-w-0"
                render={<Link to="/" className="min-w-0 justify-start" />}
              >
                <span className="truncate">{t("onboarding.backToApp")}</span>
              </Button>
            )}
            <div className="shrink-0">
              <NavUser variant="minimal" />
            </div>
          </div>
        </div>

        <div className="mb-8 flex items-center gap-2">
          {steps.map((s, i) => (
            <div key={s} className="flex flex-1 items-center gap-2">
              <div
                className={cn(
                  "h-1.5 w-full rounded-full transition-colors",
                  i <= currentIndex ? "bg-primary" : "bg-muted",
                )}
              />
            </div>
          ))}
        </div>

        <div className="text-muted-foreground mb-1 text-sm">
          {t("onboarding.stepLabel", { current: currentIndex + 1, total: totalSteps })}
        </div>

        <div className="mb-6">
          {title ? (
            <>
              <h1 className="text-xl font-bold">{title}</h1>
              {subtitle && <p className="text-muted-foreground mt-1 text-sm">{subtitle}</p>}
            </>
          ) : (
            <>
              <SkeletonLine className="w-56 text-xl font-bold" />
              <SkeletonLine className="mt-1 w-72 text-sm" />
            </>
          )}
        </div>

        <div className="mb-6 max-h-[40dvh] overflow-y-auto">{children}</div>

        {nav && (
          <div className="border-border flex items-center gap-2 border-t pt-4">
            {onBack ? (
              <Button variant="ghost" size="sm" onClick={onBack}>
                <ArrowLeft className="mr-1" />
                {t("btn.back")}
              </Button>
            ) : (
              <div />
            )}
            <div className="ml-auto flex items-center gap-2">
              {onNext && (
                <Button onClick={onNext} disabled={nextDisabled || nextPending}>
                  {nextPending ? t("onboarding.saving") : nextLabel || t("onboarding.next")}
                  {!nextPending && <ArrowRight className="ml-1" />}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
