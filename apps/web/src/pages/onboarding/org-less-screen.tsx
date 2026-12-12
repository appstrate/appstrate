// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Mail } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { TextSkeleton } from "../../components/loading-skeletons";
import { useAuth } from "../../hooks/use-auth";
import { usePageBreadcrumb } from "../../hooks/use-page-breadcrumb";

/**
 * The body of both, in the Instance shell's column: the message, then who is signed in and the way
 * out, known without a read.
 */
function OrgLessBody({ children }: { children: ReactNode }) {
  const { t } = useTranslation("settings");
  const { user, logout } = useAuth();

  return (
    <div className="flex flex-col items-center gap-6 text-center">
      {children}
      {user?.email && (
        <p className="text-muted-foreground text-xs">
          {t("onboarding.signedInAs", { email: user.email })}
        </p>
      )}
      <Button variant="outline" onClick={() => void logout()}>
        {t("onboarding.logout")}
      </Button>
    </div>
  );
}

/** A screen shown to a signed-in account that belongs to no organization: what it is waiting for. */
export function OrgLessScreen({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children?: ReactNode;
}) {
  usePageBreadcrumb([{ label: title }]);
  return (
    <OrgLessBody>
      <div className="bg-muted flex size-12 items-center justify-center rounded-full">
        <Mail className="text-muted-foreground size-6" aria-hidden />
      </div>
      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        <p className="text-muted-foreground text-sm">{subtitle}</p>
      </div>
      {children}
    </OrgLessBody>
  );
}

/** `OrgLessScreen` while what it will say is still being read. */
export function OrgLessScreenSkeleton() {
  return (
    <OrgLessBody>
      <Skeleton className="size-12 rounded-full" />
      <TextSkeleton lines={3} className="w-full" />
    </OrgLessBody>
  );
}
