// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Mail } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { TextSkeleton } from "../../components/loading-skeletons";
import { useAuth } from "../../hooks/use-auth";

/**
 * The frame of a screen shown to a signed-in account that belongs to no
 * organization: what it is waiting for, then who is signed in and the way out.
 */
export function OrgLessScreen({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation("settings");
  const { user, logout } = useAuth();

  return (
    <div className="flex min-h-dvh items-center justify-center px-4 py-8">
      <div className="flex w-full max-w-md flex-col items-center gap-6 text-center">
        <div className="bg-muted flex size-12 items-center justify-center rounded-full">
          <Mail className="text-muted-foreground size-6" aria-hidden />
        </div>
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="text-muted-foreground text-sm">{subtitle}</p>
        </div>
        {children}
        {user?.email && (
          <p className="text-muted-foreground text-xs">
            {t("onboarding.waitingSignedInAs", { email: user.email })}
          </p>
        )}
        <Button variant="outline" onClick={() => void logout()}>
          {t("onboarding.waitingLogout")}
        </Button>
      </div>
    </div>
  );
}

/** `OrgLessScreen` while what it will say is still being read. */
export function OrgLessScreenSkeleton() {
  return (
    <div className="flex min-h-dvh items-center justify-center px-4 py-8">
      <div className="flex w-full max-w-md flex-col items-center gap-6">
        <Skeleton className="size-12 rounded-full" />
        <TextSkeleton lines={3} className="w-full" />
      </div>
    </div>
  );
}
