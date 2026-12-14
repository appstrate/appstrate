// SPDX-License-Identifier: Apache-2.0

import { useState, useEffect, useRef } from "react";
import { Navigate, useNavigate, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useWatch } from "react-hook-form";
import { useAppForm } from "../../hooks/use-app-form";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { FieldError } from "@appstrate/ui/components/field";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { FormItem } from "@/components/app-ui/form-item";
import { $api, ApiError } from "../../api/client";
import { useStore } from "zustand";
import { useOrg } from "../../hooks/use-org";
import { useAuth, useCanCreateOrg } from "../../hooks/use-auth";
import { usePendingInvitations } from "../../hooks/use-invitations";
import { exitViewAs } from "../../stores/view-as-store";
import { scopeMemoryStore } from "../../stores/scope-memory-store";
import { createStepRedirect, createStepView, lastOpenedOrg } from "../../lib/onboarding-entry";
import { toSlug, toLiveSlug } from "../../lib/strings";
import { OnboardingLayout, useOnboardingNav } from "../../components/onboarding-layout";
import { orgKeys, removeOrgScopedQueries } from "../../lib/query-keys";
import { errorMessage, errorField } from "../../lib/mutation-error";
import { Waiting } from "../../components/loading-skeletons";
import { SkeletonLine } from "../../components/skeleton-line";
import { RetryAlert } from "../../components/retry-alert";
import { PendingInvitationList } from "./pending-invitations";

function suggestOrgDefaults(
  user: { email: string; name?: string },
  language: string,
): { name: string; slug: string } {
  const displayName = user.name || user.email.split("@")[0]!;
  const name =
    language === "fr" ? `Organisation de ${displayName}` : `${displayName}'s Organization`;
  return { name, slug: toSlug(displayName) };
}

interface CreateOrgFormData {
  name: string;
  slug: string;
}

export function OnboardingCreateStep() {
  const { t, i18n } = useTranslation(["settings", "common"]);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { orgs, loading } = useOrg();
  const lastOrgId = useStore(scopeMemoryStore, (s) => s.lastOrgId);
  const { user } = useAuth();
  const canCreateOrg = useCanCreateOrg();
  const { nextRouteIn } = useOnboardingNav("create");

  const location = useLocation();
  const fromSwitcher = (location.state as { fromSwitcher?: boolean })?.fromSwitcher;

  // A first organization is not always one to create: an account that signed up
  // without opening its invitation link is shown the invitation before the form.
  const invitationsQuery = usePendingInvitations(
    !fromSwitcher && canCreateOrg && !loading && orgs.length === 0,
  );
  const invitations = invitationsQuery.data ?? [];
  const [createInstead, setCreateInstead] = useState(false);
  const view = createStepView({
    loading,
    hasOrg: orgs.length > 0,
    fromSwitcher: !!fromSwitcher,
    canCreateOrg,
    invitationsLoading: invitationsQuery.isLoading,
    invitationCount: invitations.length,
    createInstead,
  });

  // Organization already created (back navigation): skip to the next step of the one the reader
  // last opened (this address names none).
  const resumeSlug = lastOpenedOrg(orgs, lastOrgId)?.slug;
  useEffect(() => {
    const next = view === "next" && resumeSlug ? nextRouteIn(resumeSlug) : null;
    if (next) navigate(next, { replace: true });
  }, [view, resumeSlug, navigate, nextRouteIn]);

  const {
    register,
    handleSubmit,
    control,
    setValue,
    reset,
    setError,
    showError,
    formState: { errors },
  } = useAppForm<CreateOrgFormData>({
    defaultValues: { name: "", slug: "" },
  });

  const [slugEdited, setSlugEdited] = useState(false);
  const [slugOpen, setSlugOpen] = useState(false);
  const nameValue = useWatch({ control, name: "name" });
  const slugValue = useWatch({ control, name: "slug" });

  // Pre-fill form for first org once user data is available.
  // The suggested slug intentionally differs from toSlug(name) (e.g. "pierre" vs
  // "pierres-organization"), so name→slug sync is driven by the name field's
  // onChange — not a useEffect watcher that would clobber the suggestion.
  const defaultAppliedRef = useRef(false);
  useEffect(() => {
    if (defaultAppliedRef.current) return;
    const isFirstOrg = !fromSwitcher && orgs.length === 0;
    if (!isFirstOrg || !user) return;
    defaultAppliedRef.current = true;
    reset(suggestOrgDefaults(user, i18n.language));
  }, [fromSwitcher, orgs, user, i18n.language, reset]);

  const createMutation = $api.useMutation("post", "/api/orgs", {
    meta: { errorHandledByCaller: true },
    onSuccess: async (data) => {
      // The org list is served solely by the legacy ["orgs"] key (use-org.ts).
      await queryClient.invalidateQueries({ queryKey: orgKeys.all });
      // The new organization's own onboarding: its address names it (the list above taught the slug).
      exitViewAs();
      removeOrgScopedQueries(queryClient);
      const next = nextRouteIn(data.slug);
      if (next) navigate(next);
    },
    onError: (err) => {
      const message = errorMessage(err);
      // A taken or reserved slug, or a slug the body validation refused: the field is folded by default.
      const aboutSlug =
        (err instanceof ApiError && (err.code === "slug_taken" || err.code === "slug_reserved")) ||
        errorField(err) === "slug";
      if (aboutSlug) {
        setSlugOpen(true);
        setError("slug", { message });
      } else {
        setError("root", { message });
      }
    },
  });

  const onSubmit = (data: CreateOrgFormData) => {
    createMutation.mutate({ body: { name: data.name.trim(), slug: data.slug.trim() } });
  };

  // The server refuses this user's `POST /api/orgs` (closed instance): no form.
  // Decided once the org list is known — "has none" is not "not loaded yet".
  const redirect = loading
    ? null
    : createStepRedirect({ canCreateOrg, hasOrg: orgs.length > 0, fromSwitcher: !!fromSwitcher });
  if (redirect) return <Navigate to={redirect} replace />;
  if (view === "invitations")
    return (
      <OnboardingLayout
        step="create"
        title={t("onboarding.invitationsTitle", { count: invitations.length })}
        subtitle={t("onboarding.invitationsSubtitle", { count: invitations.length })}
        nav={false}
      >
        <PendingInvitationList
          invitations={invitations}
          onCreateOwn={() => setCreateInstead(true)}
        />
      </OnboardingLayout>
    );
  // The form's frame, which most accounts get. No heading yet: the step opens on
  // the invitations or on the form, each under its own.
  if (view === "skeleton")
    return (
      <OnboardingLayout
        step="create"
        onNext={() => {}}
        nextDisabled
        nextLabel={t("common:btn.create")}
      >
        <Waiting className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <SkeletonLine className="w-12 text-sm leading-none font-medium" />
            <Skeleton className="h-10 w-full" />
          </div>
          <SkeletonLine className="w-56 text-sm" />
        </Waiting>
      </OnboardingLayout>
    );

  return (
    <OnboardingLayout
      step="create"
      title={t("onboarding.createTitle")}
      subtitle={t("onboarding.createSubtitle")}
      onNext={handleSubmit(onSubmit)}
      nextDisabled={!nameValue.trim() || !slugValue.trim()}
      nextPending={createMutation.isPending}
      nextLabel={t("common:btn.create")}
    >
      <form onSubmit={handleSubmit(onSubmit)}>
        <div className="flex flex-col gap-4">
          {invitationsQuery.isError && (
            <RetryAlert
              message={t("onboarding.invitationsLoadError")}
              onRetry={() => void invitationsQuery.refetch()}
            />
          )}
          {createInstead && invitations.length > 0 && (
            <Alert
              role="note"
              variant="info"
              size="sm"
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setCreateInstead(false)}
                >
                  {t("onboarding.invitationsNoticeView", { count: invitations.length })}
                </Button>
              }
            >
              <AlertDescription>
                {t("onboarding.invitationsNotice", { count: invitations.length })}
              </AlertDescription>
            </Alert>
          )}
          <FormItem
            id="org-name"
            label={t("spaces.nameLabel")}
            error={showError("name") ? errors.name?.message : undefined}
          >
            <Input
              type="text"
              {...register("name", {
                validate: (v) => {
                  if (!v.trim()) return t("validation.required", { ns: "common" });
                  return true;
                },
                onChange: (e) => {
                  if (!slugEdited) setValue("slug", toSlug(e.target.value));
                },
              })}
              placeholder={t("createOrg.namePlaceholder")}
              autoFocus
              autoComplete="organization"
            />
          </FormItem>

          <div className="grid gap-2">
            {slugOpen ? (
              <FormItem
                id="org-slug"
                label={t("createOrg.slug")}
                hint={t("createOrg.slugHint")}
                error={showError("slug") ? errors.slug?.message : undefined}
              >
                <Input
                  type="text"
                  {...register("slug", {
                    validate: (v) => {
                      if (!v.trim()) return t("validation.required", { ns: "common" });
                      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(v.trim()))
                        return t("validation.slugFormat", { ns: "common" });
                      return true;
                    },
                    onChange: (e) => {
                      setSlugEdited(true);
                      setValue("slug", toLiveSlug(e.target.value));
                    },
                    onBlur: () => {
                      setValue("slug", toSlug(slugValue));
                    },
                  })}
                  placeholder={t("createOrg.slugPlaceholder")}
                  autoFocus
                />
              </FormItem>
            ) : (
              <div className="text-muted-foreground flex items-center gap-2 text-sm">
                <span>
                  {t("createOrg.slugLabel")}{" "}
                  <span className="text-foreground font-medium">{slugValue || "—"}</span>
                </span>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto p-0"
                  onClick={() => setSlugOpen(true)}
                >
                  {t("common:btn.edit")}
                </Button>
              </div>
            )}
          </div>

          {errors.root && <FieldError>{errors.root.message}</FieldError>}
        </div>
      </form>
    </OnboardingLayout>
  );
}
