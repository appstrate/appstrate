// SPDX-License-Identifier: Apache-2.0

import { onboardingPath, type OnboardingStep } from "./addresses";

/** Every step of the onboarding, the first of which (`create`) is the only one that names no organization. */
export type OnboardingStepKey = "create" | OnboardingStep;

/** The onboarding's steps in order; `plan` only with billing (`@appstrate/module-billing`). */
export function onboardingSteps(billing: boolean): OnboardingStepKey[] {
  return billing
    ? ["create", "plan", "model", "members", "done"]
    : ["create", "model", "members", "done"];
}

/** A step's address: `create` names no organization, the others name `org` (`null` before it is known). */
export function onboardingStepPath(step: OnboardingStepKey, org: string | null): string | null {
  if (step === "create") return "/onboarding/create";
  return org ? onboardingPath(org, step) : null;
}

/** The addresses before and after `current` in `steps`, the later ones named in `org`. */
export function onboardingNeighbours(
  steps: readonly OnboardingStepKey[],
  current: OnboardingStepKey,
  org: string | null,
): { next: string | null; prev: string | null } {
  const index = steps.indexOf(current);
  const at = (i: number) => {
    const step = steps[i];
    return step ? onboardingStepPath(step, org) : null;
  };
  return { next: index < 0 ? null : at(index + 1), prev: index < 0 ? null : at(index - 1) };
}

/**
 * The organization the reader opens when no address names one (`/`, the create step of an account
 * that has some): the last one they opened, else their first.
 */
export function lastOpenedOrg<T extends { id: string }>(
  orgs: readonly T[],
  lastOrgId: string | null,
): T | undefined {
  return orgs.find((o) => o.id === lastOrgId) ?? orgs[0];
}

/** Where a user with no organization lands: the form `POST /api/orgs` would accept, else the waiting page. */
export function orgLessEntry(canCreateOrg: boolean): "/onboarding/create" | "/onboarding/waiting" {
  return canCreateOrg ? "/onboarding/create" : "/onboarding/waiting";
}

/** Where the waiting page sends a user who is not waiting; `null` when they are. */
export function waitingStepRedirect(state: {
  canCreateOrg: boolean;
  hasOrg: boolean;
}): "/" | "/onboarding/create" | null {
  if (state.hasOrg) return "/";
  const entry = orgLessEntry(state.canCreateOrg);
  return entry === "/onboarding/waiting" ? null : entry;
}

/**
 * Where the creation form sends a user who may not use it; `null` leaves the
 * page in charge (with an organization it is a step of that org's onboarding).
 */
export function createStepRedirect(state: {
  canCreateOrg: boolean;
  hasOrg: boolean;
  fromSwitcher: boolean;
}): "/onboarding/waiting" | "/onboarding/create" | "/" | null {
  if (state.canCreateOrg) return null;
  if (!state.hasOrg) return orgLessEntry(false);
  return state.fromSwitcher ? "/" : null;
}

/**
 * What the creation step draws: `next` is the step after it (an organization
 * exists already), drawn as the form until the page has moved on. The
 * invitations are read for an account that arrived with no organization. A join
 * adds one, which stops that read without dropping what it returned: the list
 * stays drawn (`invitationCount` is tested before `hasOrg`) while the app opens,
 * in place of the next step.
 */
export function createStepView(state: {
  loading: boolean;
  hasOrg: boolean;
  fromSwitcher: boolean;
  canCreateOrg: boolean;
  invitationsLoading: boolean;
  invitationCount: number;
  createInstead: boolean;
}): "skeleton" | "invitations" | "next" | "form" {
  // The switcher asks for another organization; only a closed instance's redirect is awaited.
  if (state.fromSwitcher) return state.loading && !state.canCreateOrg ? "skeleton" : "form";
  if (state.loading) return "skeleton";
  if (state.invitationCount > 0 && !state.createInstead) return "invitations";
  if (state.hasOrg) return "next";
  return state.invitationsLoading ? "skeleton" : "form";
}
