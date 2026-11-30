// SPDX-License-Identifier: Apache-2.0

/**
 * Per-space authentication settings tab.
 *
 * Exposes CRUD for:
 *  - SMTP transport (verification emails, magic-link, password reset for
 *    `level=space` OAuth clients referencing this space)
 *  - Google OAuth App credentials (per-tenant Google sign-in)
 *  - GitHub OAuth App credentials (per-tenant GitHub sign-in)
 *
 * Row absent → feature disabled for this space's OIDC clients. No fallback to
 * instance-level env creds. Secrets are write-only: the backend never
 * returns `pass` / `client_secret`, and every save submits them again.
 *
 * A personal space takes no end-user sign-in (the server refuses the writes),
 * so there a row that exists is shown only to be deleted.
 */

import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Mail, Trash2, Send } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { Input } from "@appstrate/ui/components/input";
import { FormItem } from "@/components/app-ui/form-item";
import { OptionSelect } from "@/components/app-ui/option-select";
import { Badge } from "@appstrate/ui/components/badge";
import { SkeletonBadge } from "@/components/skeleton-line";
import { FormSkeleton } from "@/components/form-skeleton";
import { ConfirmModal } from "@/components/confirm-modal";
import { ErrorState } from "@/components/page-states";
import { FormModal } from "@/components/form-modal";
import { GitHubIcon, GoogleIcon } from "@/components/icons";
import { usePermissions } from "@/hooks/use-permissions";
import { useSettingDraft } from "@/hooks/use-setting-draft";
import { useSaveAction } from "@/hooks/use-save-action";
import { SaveControls } from "@/components/settings/manual-save";
import {
  useSmtpConfig,
  useUpsertSmtpConfig,
  useDeleteSmtpConfig,
  useTestSmtp,
  useSocialProvider,
  useUpsertSocialProvider,
  useDeleteSocialProvider,
  type SocialProviderId,
  type SmtpConfigView,
  type SocialProviderView,
} from "../hooks/use-space-auth-config";

export function SpaceAuthTab() {
  const { t } = useTranslation(["settings", "common"]);
  const { inPersonalSpace: personal } = usePermissions();

  return (
    <div className="flex max-w-2xl flex-col gap-10">
      {/* Read as the organization's own sign-in otherwise: say whose sign-in this is. */}
      <div className="flex flex-col gap-2">
        <p className="text-muted-foreground max-w-xl text-sm">{t("settings:spaceAuth.intro")}</p>
        {personal && (
          <p className="text-muted-foreground max-w-xl text-sm">
            {t("settings:spaceAuth.personalSpace")}
          </p>
        )}
      </div>
      <SmtpSection personal={personal} />
      <SocialSection
        provider="google"
        title={t("settings:spaceAuth.googleTitle")}
        icon="google"
        personal={personal}
      />
      <SocialSection
        provider="github"
        title={t("settings:spaceAuth.githubTitle")}
        icon="github"
        personal={personal}
      />
    </div>
  );
}

// ─── SMTP ────────────────────────────────────────────────────────────────────

function SmtpSection({ personal }: { personal: boolean }) {
  const { t } = useTranslation(["settings", "common"]);
  const { data: config, error } = useSmtpConfig();
  const upsert = useUpsertSmtpConfig();
  const del = useDeleteSmtpConfig();
  const test = useTestSmtp();
  const [testing, setTesting] = useState(false);
  // A read still in flight or failed seeds nothing: the form shows no savable empty row.
  const draft = useSettingDraft(config ? fromSmtp(config) : emptySmtp());
  const form = draft.value;
  const setForm = draft.set;
  const formRef = useRef<HTMLFormElement>(null);
  const initial = config ?? null;

  const action = useSaveAction(async () => {
    if (!formRef.current?.reportValidity()) throw new Error("invalid form");
    const sent = draft.value;
    await upsert.mutateAsync({
      host: sent.host.trim(),
      port: Number(sent.port),
      username: sent.username,
      pass: sent.pass,
      from_address: sent.fromAddress.trim(),
      from_name: sent.fromName.trim() || null,
      secure_mode: sent.secureMode,
    });
    // The secret never comes back: the stored baseline holds it empty.
    draft.accept(sent, { ...sent, pass: "" });
  });
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void action.save().catch(() => {});
  };

  return (
    <>
      <ProviderConfigSection
        icon={<Mail className="size-5" />}
        title={t("settings:spaceAuth.smtpTitle")}
        hint={t("settings:spaceAuth.smtpHint")}
        config={config}
        error={error}
        personal={personal}
        del={del}
        deleteTitle={t("settings:spaceAuth.smtpDeleteTitle")}
        deleteDescription={t("settings:spaceAuth.smtpDeleteConfirm")}
      >
        {(deleteButton) => (
          <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-4">
              <FormItem id="smtp-host" label={requiredLabel(t("settings:spaceAuth.smtpHost"))}>
                <Input
                  value={form.host}
                  onChange={(e) => setForm({ ...form, host: e.target.value })}
                  placeholder="smtp.example.com"
                  required
                />
              </FormItem>
              <FormItem id="smtp-port" label={requiredLabel(t("settings:spaceAuth.smtpPort"))}>
                <Input
                  type="number"
                  min={1}
                  max={65535}
                  value={form.port}
                  onChange={(e) => setForm({ ...form, port: e.target.value })}
                  required
                />
              </FormItem>
              <FormItem
                id="smtp-username"
                label={requiredLabel(t("settings:spaceAuth.smtpUsername"))}
              >
                <Input
                  value={form.username}
                  onChange={(e) => setForm({ ...form, username: e.target.value })}
                  required
                />
              </FormItem>
              <FormItem
                id="smtp-pass"
                label={requiredLabel(t("common:claim.passwordLabel"))}
                hint={initial ? t("settings:spaceAuth.smtpPassReuploadHint") : undefined}
              >
                <Input
                  type="password"
                  value={form.pass}
                  onChange={(e) => setForm({ ...form, pass: e.target.value })}
                  required
                />
              </FormItem>
              <FormItem
                id="smtp-from-address"
                label={requiredLabel(t("settings:spaceAuth.smtpFromAddress"))}
              >
                <Input
                  type="email"
                  value={form.fromAddress}
                  onChange={(e) => setForm({ ...form, fromAddress: e.target.value })}
                  placeholder="noreply@tenant.com"
                  required
                />
              </FormItem>
              <FormItem id="smtp-from-name" label={t("settings:spaceAuth.smtpFromName")}>
                <Input
                  value={form.fromName}
                  onChange={(e) => setForm({ ...form, fromName: e.target.value })}
                  placeholder={t("settings:spaceAuth.smtpFromNamePlaceholder")}
                />
              </FormItem>
              <FormItem id="smtp-secure-mode" label={t("settings:spaceAuth.smtpSecureMode")}>
                <OptionSelect
                  value={form.secureMode}
                  onValueChange={(v) =>
                    setForm({ ...form, secureMode: v as SmtpConfigView["secure_mode"] })
                  }
                  options={[
                    { value: "auto", label: t("settings:spaceAuth.secureModeAuto") },
                    { value: "tls", label: "TLS" },
                    { value: "starttls", label: "STARTTLS" },
                    { value: "none", label: t("settings:spaceAuth.secureModeNone") },
                  ]}
                />
              </FormItem>
            </div>

            <SaveControls dirty={draft.dirty} onDiscard={draft.reset} action={action} />
            <div className="flex flex-wrap gap-2">
              {initial && (
                <Button type="button" variant="outline" onClick={() => setTesting(true)}>
                  <Send />
                  {t("settings:spaceAuth.smtpTest")}
                </Button>
              )}
              {deleteButton}
            </div>
          </form>
        )}
      </ProviderConfigSection>

      {!personal && !!initial && testing && (
        <SmtpTestModal
          onClose={() => setTesting(false)}
          isPending={test.isPending}
          onSend={(to) =>
            test.mutate(to, {
              // A failed SMTP send is a non-2xx response (the server surfaces
              // the SMTP error verbatim), which the mutation cache toasts.
              onSuccess: () => {
                toast.success(t("settings:spaceAuth.smtpTestOk"));
                setTesting(false);
              },
            })
          }
        />
      )}
    </>
  );
}

function SmtpTestModal({
  onClose,
  isPending,
  onSend,
}: {
  onClose: () => void;
  isPending: boolean;
  onSend: (to: string) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const [to, setTo] = useState("");
  return (
    <FormModal
      onClose={onClose}
      title={t("settings:spaceAuth.smtpTestTitle")}
      isPending={isPending}
      submitLabel={t("settings:spaceAuth.smtpTest")}
      submitDisabled={!to}
      onSubmit={(e) => {
        e.preventDefault();
        onSend(to);
      }}
    >
      <FormItem id="smtp-test-to" label={t("settings:spaceAuth.smtpTestTo")}>
        <Input
          type="email"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          placeholder="you@example.com"
        />
      </FormItem>
    </FormModal>
  );
}

// ─── Social provider ─────────────────────────────────────────────────────────

function SocialSection({
  provider,
  title,
  icon,
  personal,
}: {
  provider: SocialProviderId;
  title: string;
  icon: "google" | "github";
  personal: boolean;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const { data: config, error } = useSocialProvider(provider);
  const upsert = useUpsertSocialProvider(provider);
  const del = useDeleteSocialProvider(provider);
  const draft = useSettingDraft(config ? fromSocial(config) : emptySocial());
  const form = draft.value;
  const setForm = draft.set;
  const formRef = useRef<HTMLFormElement>(null);
  const Icon = icon === "github" ? GitHubIcon : GoogleIcon;

  const action = useSaveAction(async () => {
    if (!formRef.current?.reportValidity()) throw new Error("invalid form");
    const sent = draft.value;
    await upsert.mutateAsync({
      client_id: sent.clientId.trim(),
      client_secret: sent.clientSecret,
      scopes: sent.scopes.trim() ? sent.scopes.split(/[\s,]+/).filter(Boolean) : null,
    });
    draft.accept(sent, { ...sent, clientSecret: "" });
  });
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void action.save().catch(() => {});
  };

  return (
    <ProviderConfigSection
      icon={<Icon className="size-5" aria-hidden />}
      title={title}
      hint={t("settings:spaceAuth.socialHint", { provider: title })}
      config={config}
      error={error}
      personal={personal}
      del={del}
      deleteTitle={t("settings:spaceAuth.socialDeleteTitle")}
      deleteDescription={t("settings:spaceAuth.socialDeleteConfirm", { provider: title })}
    >
      {(deleteButton) => (
        <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-4">
          <FormItem id={`${provider}-client-id`} label={requiredLabel("Client ID")}>
            <Input
              value={form.clientId}
              onChange={(e) => setForm({ ...form, clientId: e.target.value })}
              required
            />
          </FormItem>
          <FormItem
            id={`${provider}-client-secret`}
            label={requiredLabel("Client Secret")}
            hint={config ? t("settings:spaceAuth.socialSecretReuploadHint") : undefined}
          >
            <Input
              type="password"
              value={form.clientSecret}
              onChange={(e) => setForm({ ...form, clientSecret: e.target.value })}
              required
            />
          </FormItem>
          <FormItem
            id={`${provider}-scopes`}
            label={t("settings:spaceAuth.socialScopes")}
            hint={t("settings:spaceAuth.socialScopesHint")}
          >
            <Input
              value={form.scopes}
              onChange={(e) => setForm({ ...form, scopes: e.target.value })}
              placeholder={provider === "google" ? "openid email profile" : "read:user user:email"}
            />
          </FormItem>

          <SaveControls dirty={draft.dirty} onDiscard={draft.reset} action={action} />
          {deleteButton && <div className="flex gap-2">{deleteButton}</div>}
        </form>
      )}
    </ProviderConfigSection>
  );
}

// ─── bits ────────────────────────────────────────────────────────────────────

/**
 * Shared skeleton of a per-space provider config: title, configured badge,
 * hint, the form (hidden in a personal space, where an existing row is only
 * deletable) and the delete confirmation. `children` receives the delete
 * button, or null when there is no row to delete.
 *
 * Until the read answers, the badge and the form hold their place; a failed
 * read shows the error and neither: « Non configuré » and a savable empty form
 * would invite overwriting a row that may exist.
 */
function ProviderConfigSection({
  icon,
  title,
  hint,
  config,
  error,
  personal,
  del,
  deleteTitle,
  deleteDescription,
  children,
}: {
  icon: ReactNode;
  title: string;
  hint: string;
  /** The stored row: `null` when there is none, `undefined` until the read answers. */
  config: unknown;
  error: unknown;
  personal: boolean;
  del: { isPending: boolean; mutate: (v: undefined, o: { onSuccess: () => void }) => void };
  deleteTitle: string;
  deleteDescription: string;
  children: (deleteButton: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation("settings");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const failed = config === undefined && error != null;
  const loading = config === undefined && !failed;
  const configured = config != null;

  if (config === null && personal) return null;

  const deleteButton = configured ? (
    <DeleteConfigButton disabled={del.isPending} onClick={() => setConfirmDelete(true)} />
  ) : null;

  return (
    <section className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          {icon}
          {title}
          {failed ? null : loading ? (
            <SkeletonBadge className="w-24" />
          ) : configured ? (
            <Badge variant="running">{t("spaceAuth.configured")}</Badge>
          ) : (
            <Badge variant="secondary">{t("spaceAuth.notConfigured")}</Badge>
          )}
        </h2>
        <p className="text-muted-foreground text-sm">{hint}</p>
      </header>

      {failed ? (
        <ErrorState error={error} compact />
      ) : loading ? (
        // The form itself, empty and inert — the shape it keeps when nothing is configured.
        personal ? null : (
          <FormSkeleton>{children(null)}</FormSkeleton>
        )
      ) : personal ? (
        <div>{deleteButton}</div>
      ) : (
        children(deleteButton)
      )}

      <ConfirmModal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={deleteTitle}
        description={deleteDescription}
        confirmLabel={t("btn.delete", { ns: "common" })}
        isPending={del.isPending}
        onConfirm={() =>
          del.mutate(undefined, {
            onSuccess: () => setConfirmDelete(false),
          })
        }
      />
    </section>
  );
}

function DeleteConfigButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  const { t } = useTranslation("common");
  return (
    <Button type="button" variant="destructive" onClick={onClick} disabled={disabled}>
      <Trash2 />
      {t("btn.delete")}
    </Button>
  );
}

/** A field's label, with the red « * » that marks it required. */
function requiredLabel(text: string) {
  return (
    <>
      {text}
      <span className="text-destructive"> *</span>
    </>
  );
}

function emptySmtp() {
  return {
    host: "",
    port: "587",
    username: "",
    pass: "",
    fromAddress: "",
    fromName: "",
    secureMode: "auto" as SmtpConfigView["secure_mode"],
  };
}

function fromSmtp(c: SmtpConfigView) {
  return {
    host: c.host,
    port: String(c.port),
    username: c.username,
    pass: "",
    fromAddress: c.from_address,
    fromName: c.from_name ?? "",
    secureMode: c.secure_mode,
  };
}

function emptySocial() {
  return { clientId: "", clientSecret: "", scopes: "" };
}

function fromSocial(c: SocialProviderView) {
  return {
    clientId: c.client_id,
    clientSecret: "",
    scopes: (c.scopes ?? []).join(" "),
  };
}
