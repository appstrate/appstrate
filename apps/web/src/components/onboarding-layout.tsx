// SPDX-License-Identifier: Apache-2.0

/**
 * An onboarding step's page, inside the shell of its address's level: the create step
 * (`/onboarding/create`, no organization yet) in the Instance shell, every later step
 * (`/o/<org>/onboarding/…`) in the Organization shell, whose rail lists the steps
 * (`OnboardingRailGroup`). The step's title is the header's (`ShellPageHeading`), its trail the
 * onboarding's; the page draws its progress (below `md` only where the rail lists the steps), its
 * content and its Back / Next row.
 */
import { useMemo } from "react";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  CreditCard,
  Sparkles,
  Users,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { useOrgSlug } from "../hooks/use-scope";
import { usePageBreadcrumb } from "../hooks/use-page-breadcrumb";
import {
  onboardingNeighbours,
  onboardingStepPath,
  onboardingSteps,
  type OnboardingStepKey,
} from "../lib/onboarding-entry";
import { useAppConfig } from "../hooks/use-app-config";
import { RailGroup } from "./settings/rail-shell";
import { RailLink } from "./settings/rail-link";
import { ShellPageHeading } from "./shell-page-heading";

/** Each step's name, in the rail and in the trail. */
const STEP_LABEL_KEY: Record<OnboardingStepKey, string> = {
  create: "onboarding.stepName.create",
  plan: "onboarding.stepName.plan",
  model: "onboarding.stepName.model",
  members: "onboarding.stepName.members",
  done: "onboarding.stepName.done",
};

const STEP_ICON: Record<OnboardingStepKey, LucideIcon> = {
  create: Building2,
  plan: CreditCard,
  model: Sparkles,
  members: Users,
  done: CheckCircle2,
};

/** The onboarding steps, filtered by feature flags (`plan` only with billing, `@appstrate/module-billing`). */
function useOnboardingSteps(): readonly OnboardingStepKey[] {
  const { features } = useAppConfig();
  return useMemo(() => onboardingSteps(!!features.billing), [features.billing]);
}

// eslint-disable-next-line react-refresh/only-export-components
export function useOnboardingNav(current: OnboardingStepKey) {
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
 * The Organization shell's rail on an onboarding step: the steps in order, the current one
 * marked. The organization's steps are addresses of their own; the create step is behind the
 * reader (the organization exists), so it is drawn done, not linked.
 */
export function OnboardingRailGroup({ asList }: { asList: boolean }) {
  const { t } = useTranslation("settings");
  const steps = useOnboardingSteps();
  const org = useOrgSlug();
  const { pathname } = useLocation();
  const title = t("onboarding.stepsTitle");
  return (
    <RailGroup title={title}>
      <nav className="mt-1.5 flex flex-col gap-0.5" aria-label={title}>
        {steps.map((step) => {
          const to = step === "create" ? null : onboardingStepPath(step, org);
          const label = t(STEP_LABEL_KEY[step]);
          return to ? (
            <RailLink
              key={step}
              item={{ to, icon: STEP_ICON[step] }}
              label={label}
              active={pathname === to}
              asList={asList}
            />
          ) : (
            <div
              key={step}
              className={cn(
                "text-muted-foreground grid grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-2 px-2 py-1.5 text-sm",
                asList && "min-h-11 gap-3",
              )}
            >
              <Check className="size-4 shrink-0" aria-hidden />
              <span className="leading-snug break-words">{label}</span>
            </div>
          );
        })}
      </nav>
    </RailGroup>
  );
}

interface OnboardingLayoutProps {
  step: OnboardingStepKey;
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
  const { steps, index: currentIndex, total: totalSteps } = useOnboardingNav(step);
  // The create step names « Nouvelle organisation »; a later one, the onboarding then the step.
  usePageBreadcrumb(
    step === "create"
      ? [{ label: t("common:switcher.newOrg") }]
      : [{ label: t("onboarding.stepsTitle") }, { label: t(STEP_LABEL_KEY[step]) }],
  );

  return (
    <div className="w-full">
      <ShellPageHeading title={title} description={subtitle} />
      {/* The progress; from `md` up a later step's rail lists the steps, so only the create step
          (in the Instance shell, which has no rail) keeps it there. */}
      <div className={cn(step !== "create" && "md:hidden")}>
        <div className="mb-2 flex items-center gap-2">
          {steps.map((s, i) => (
            <div
              key={s}
              className={cn(
                "h-1.5 flex-1 rounded-full transition-colors",
                i <= currentIndex ? "bg-primary" : "bg-muted",
              )}
            />
          ))}
        </div>
        <div className="text-muted-foreground mb-6 text-sm">
          {t("onboarding.stepLabel", { current: currentIndex + 1, total: totalSteps })}
        </div>
      </div>

      <div className="mb-6">{children}</div>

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
  );
}
