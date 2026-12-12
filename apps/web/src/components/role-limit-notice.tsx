// SPDX-License-Identifier: Apache-2.0

/**
 * What a role does not let the reader see or do, said where the content would
 * be. Tabs and sections stay the same for every role (the chat's read-only
 * composer is the same idea): what changes with the role is the content, never
 * the navigation of the page.
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { Lock } from "lucide-react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { useCurrentSpaceId } from "../hooks/use-current-space";
import { useOrgSlug } from "../hooks/use-scope";
import { useRoleRefusal } from "../hooks/use-role-refusal";
import { blamesRole, myAccessPath, roleRefusalText } from "../lib/role-refusal";

const NO_NEEDS: readonly string[] = [];

/** A refusal of the reader's role: what it refuses (a key taking `{{role}}`), and the permissions any of which would allow it. */
interface RoleRefusalAsk {
  refusal: string;
  needs: readonly string[];
  /** The space whose role refuses; the working space's by default. */
  spaceId?: string | null;
  /** A key whose sentence closes a refusal of the role. */
  then?: string;
}

/** « Voir mon accès », the action beside a refusal that `blamesRole`: the refusing space's rights. */
export function MyAccessLink({ spaceId }: { spaceId: string | null }) {
  const { t } = useTranslation();
  const org = useOrgSlug();
  if (!org) return null;
  return (
    <Button variant="outline" size="sm" render={<Link to={myAccessPath(org, spaceId)} />}>
      {t("common:roleRefusal.seeMyAccess")}
    </Button>
  );
}

/**
 * `refusal` says it in the one form of a role refusal (`roleRefusalText`), with a link to the
 * refusing space's rights in « Mon accès »; `children` says a limit that names no role, and
 * stands in for `refusal` (its `then` too) when the role is unknown or holds the permission
 * (another cause).
 */
export function RoleLimitNotice({
  refusal,
  children,
  className,
}: {
  refusal?: RoleRefusalAsk;
  children?: ReactNode;
  className?: string;
}) {
  const { t } = useTranslation();
  const workingSpaceId = useCurrentSpaceId();
  const spaceId = refusal?.spaceId === undefined ? workingSpaceId : refusal.spaceId;
  const facts = useRoleRefusal(spaceId, refusal?.needs ?? NO_NEEDS, !!refusal);
  const blamed = !!refusal && blamesRole(facts);
  const said = blamed || (!!refusal && children === undefined);

  return (
    <Alert
      role="note"
      icon={Lock}
      className={className}
      action={blamed && <MyAccessLink spaceId={facts.spaceId} />}
    >
      <AlertDescription className="text-muted-foreground">
        {refusal && said ? roleRefusalText(t, refusal.refusal, facts, refusal.then) : children}
      </AlertDescription>
    </Alert>
  );
}
