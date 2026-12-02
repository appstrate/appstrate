// SPDX-License-Identifier: Apache-2.0

// Closed-mode landing page. Displayed by `OrgGate` when
// `AUTH_DISABLE_ORG_CREATION=true` and the signed-in user has no
// organization membership. Self-hosters get a calm "wait for invitation"
// screen instead of a broken /onboarding/create flow.

import { Navigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useCanCreateOrg } from "../../hooks/use-auth";
import { useOrg } from "../../hooks/use-org";
import { usePendingInvitations } from "../../hooks/use-invitations";
import { waitingStepRedirect } from "../../lib/onboarding-entry";
import { OrgLessScreen, OrgLessScreenSkeleton } from "./org-less-screen";
import { PendingInvitationsScreen } from "./pending-invitations";

export function OnboardingWaitingStep() {
  const { t } = useTranslation("settings");
  const canCreateOrg = useCanCreateOrg();
  const { orgs, loading } = useOrg();
  // An invitation already sent to this address is the end of the wait: show it.
  const invitations = usePendingInvitations(true);

  // The page's own frame while the organizations and the invitations load, not a blank screen.
  if (loading || invitations.isLoading) return <OrgLessScreenSkeleton />;
  const redirect = waitingStepRedirect({ canCreateOrg, hasOrg: orgs.length > 0 });
  if (redirect) return <Navigate to={redirect} replace />;

  if (invitations.data?.length) return <PendingInvitationsScreen invitations={invitations.data} />;

  return (
    <OrgLessScreen
      title={t("onboarding.waitingTitle")}
      subtitle={t("onboarding.waitingSubtitle")}
    />
  );
}
