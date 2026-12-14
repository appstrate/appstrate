// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { FieldLegend } from "@appstrate/ui/components/field";
import { Input } from "@appstrate/ui/components/input";
import { Button } from "@appstrate/ui/components/button";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@appstrate/ui/components/select";
import { RoleCatalogState } from "./role-catalog-state";
import { SpaceName, type SpaceListed } from "./space-name";
import { SpaceRoleSelect } from "./space-role-select";
import { DEFAULT_SPACE_ROLE_VALUE, type SpaceRoleOption } from "../hooks/use-roles";
import type { AssignmentDraft } from "../lib/space-assignments";

/**
 * Space assignments shared by invitations and OAuth signup.
 *
 * `guest` has no implicit access anywhere, so the API refuses an empty list for
 * it (400) and refuses a non-empty one for `admin`, who already runs every
 * space — this field mirrors both rules rather than letting the user find out
 * on submit.
 */
export function SpaceAssignmentsField({
  value,
  onChange,
  disabled,
  hint,
  spaces,
  roleOptions,
  loading,
  error,
  onRetry,
  allSpacesAccess = false,
}: {
  value: AssignmentDraft[];
  onChange: (next: AssignmentDraft[]) => void;
  disabled: boolean;
  hint: string;
  spaces: SpaceListed[];
  roleOptions: SpaceRoleOption[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  allSpacesAccess?: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const unavailable = disabled || loading || !!error;
  const taken = new Set(value.map((a) => a.spaceId));
  const available = spaces.filter((s) => !taken.has(s.id));

  return (
    <fieldset className="flex min-w-0 flex-col gap-3">
      <FieldLegend variant="label">{t("orgSettings.inviteSpacesLabel")}</FieldLegend>
      <p className="text-muted-foreground text-sm">{hint}</p>
      {allSpacesAccess ? (
        <Input
          disabled
          value={t("orgSettings.allSpacesAccess")}
          aria-label={t("orgSettings.inviteSpacesLabel")}
        />
      ) : (
        <>
          <RoleCatalogState
            isLoading={loading}
            error={error}
            refetch={onRetry}
            emptyMessage={spaces.length === 0 ? t("orgSettings.assignmentsNoSpaces") : null}
          />
          {value.map((assignment, index) => {
            const space = spaces.find((s) => s.id === assignment.spaceId);
            const spaceName = space?.name ?? t("orgSettings.assignmentUnavailableSpace");
            return (
              <div
                key={assignment.spaceId}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-md border p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
              >
                {loading ? (
                  <>
                    <Skeleton className="col-span-2 h-4 w-32 sm:col-span-1" />
                    <Skeleton className="h-10 w-full min-w-0" />
                  </>
                ) : (
                  <>
                    {space ? (
                      <SpaceName
                        space={space}
                        size="md"
                        className="col-span-2 font-medium sm:col-span-1"
                      />
                    ) : (
                      <span className="col-span-2 text-sm font-medium break-words sm:col-span-1">
                        {spaceName}
                      </span>
                    )}
                    <SpaceRoleSelect
                      value={assignment.role}
                      options={roleOptions}
                      fallbackLabel={t("orgSettings.assignmentUnavailableRole")}
                      disabled={unavailable}
                      className="w-full min-w-0"
                      ariaLabel={t("orgSettings.inviteSpaceRoleAriaLabel", { space: spaceName })}
                      onValueChange={(role) =>
                        onChange(value.map((a, i) => (i === index ? { ...a, role } : a)))
                      }
                    />
                  </>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={disabled}
                  aria-label={t("orgSettings.inviteSpaceRemove")}
                  onClick={() => onChange(value.filter((_, i) => i !== index))}
                >
                  <X />
                </Button>
              </div>
            );
          })}
          {!loading && !error && available.length > 0 && (
            <Select<string>
              value={null}
              disabled={unavailable}
              onValueChange={(spaceId) =>
                onChange([...value, { spaceId, role: DEFAULT_SPACE_ROLE_VALUE }])
              }
            >
              <SelectTrigger className="w-full" aria-label={t("orgSettings.inviteSpaceAdd")}>
                <SelectValue placeholder={t("orgSettings.inviteSpaceAdd")} />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {available.map((space) => (
                    <SelectItem key={space.id} value={space.id} label={space.name}>
                      <SpaceName space={space} size="md" />
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          )}
        </>
      )}
    </fieldset>
  );
}
