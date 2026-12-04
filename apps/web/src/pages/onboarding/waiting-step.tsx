// SPDX-License-Identifier: Apache-2.0

// Closed-mode landing page. Displayed by `OrgGate` when
// `AUTH_DISABLE_ORG_CREATION=true` and the signed-in user has no
// organization membership: the invitations already sent to their address,
// else a calm "wait for invitation" screen.

import { Navigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useCanCreateOrg } from "../../hooks/use-auth";
import { useOrg } from "../../hooks/use-org";
import { usePendingInvitations } from "../../hooks/use-invitations";
import { waitingStepRedirect } from "../../lib/onboarding-entry";
import { OrgLessScreen, OrgLessScreenSkeleton } from "./org-less-screen";
import { PendingInvitationList } from "./pending-invitations";
import { RetryAlert } from "../../components/retry-alert";

export function OnboardingWaitingStep() {
  const { t } = useTranslation("settings");
  const canCreateOrg = useCanCreateOrg();
  const { orgs, loading } = useOrg();
  const redirect = loading ? null : waitingStepRedirect({ canCreateOrg, hasOrg: orgs.length > 0 });
  // An invitation already sent to this address is the end of the wait: show it.
  const invitations = usePendingInvitations(!loading && !redirect);

  if (redirect) return <Navigate to={redirect} replace />;
  if (invitations.data?.length)
    return (
      <OrgLessScreen
        title={t("onboarding.invitationsTitle", { count: invitations.data.length })}
        subtitle={t("onboarding.invitationsSubtitle", { count: invitations.data.length })}
      >
        <PendingInvitationList invitations={invitations.data} />
      </OrgLessScreen>
    );
  // The page's own frame while the organizations and the invitations load, not a blank screen.
  if (loading || invitations.isLoading) return <OrgLessScreenSkeleton />;

  return (
    <OrgLessScreen title={t("onboarding.waitingTitle")} subtitle={t("onboarding.waitingSubtitle")}>
      {invitations.isError && (
        <RetryAlert
          className="text-left"
          message={t("onboarding.invitationsLoadError")}
          onRetry={() => void invitations.refetch()}
        />
      )}
    </OrgLessScreen>
  );
}
