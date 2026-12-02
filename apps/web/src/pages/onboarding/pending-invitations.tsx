// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";
import { Card } from "@appstrate/ui/components/card";
import { IdentityTile } from "@appstrate/ui/components/identity-tile";
import { PendingButton } from "@/components/app-ui/pending-button";
import {
  useAcceptInvitation,
  useInvitationJoin,
  type PendingInvitation,
} from "../../hooks/use-invitations";
import { roleI18nKey } from "../../hooks/use-permissions";
import { orgTile } from "../../lib/identity-tile-props";

/**
 * The invitations waiting for an account that signed up without opening its
 * invitation link: one row per organization, joined on request, never on its own.
 * `onCreateOwn` is offered where the account may create an organization instead.
 */
export function PendingInvitationList({
  invitations,
  onCreateOwn,
}: {
  invitations: PendingInvitation[];
  onCreateOwn?: () => void;
}) {
  const { t } = useTranslation("settings");
  const { joining, join } = useInvitationJoin(invitations, useAcceptInvitation());

  return (
    <div className="flex w-full flex-col items-start gap-3 text-left">
      <ul className="flex w-full flex-col gap-2">
        {invitations.map(({ token, org, role, inviter_name }) => (
          <li key={token}>
            <Card className="flex items-center gap-3 p-3">
              <IdentityTile {...orgTile(org)} className="size-9 shrink-0" />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium">{org.name}</span>
                  <Badge variant="pending" className="shrink-0">
                    {t(roleI18nKey(role))}
                  </Badge>
                </div>
                {inviter_name && (
                  <p className="text-muted-foreground truncate text-xs">
                    {t("invite.from", { inviter: inviter_name })}
                  </p>
                )}
              </div>
              <PendingButton
                pending={joining === token}
                disabled={joining !== null}
                aria-label={t("invite.joinOrg", { org: org.name })}
                onClick={() => void join(token)}
              >
                {t("invite.join")}
              </PendingButton>
            </Card>
          </li>
        ))}
      </ul>
      {onCreateOwn && (
        <Button
          variant="link"
          className="h-auto p-0"
          disabled={joining !== null}
          onClick={onCreateOwn}
        >
          {t("onboarding.invitationsCreateOwn")}
        </Button>
      )}
    </div>
  );
}
