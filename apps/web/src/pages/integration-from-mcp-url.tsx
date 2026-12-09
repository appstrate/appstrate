// SPDX-License-Identifier: Apache-2.0

/**
 * Adding an integration from an MCP server URL, guided: analyse the address, review the proposal,
 * create the draft (activated here, nothing published), connect an account, choose how the
 * server's tools reach agents, then publish once — the draft's own version (1.0.0). No tool is
 * declared: they are read into the tool snapshot, which each space reviews. The only state carried
 * across a reload is `?package=<id>` once the package exists: every later step is read from the
 * package (published version, usable connection).
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { Button } from "@appstrate/ui/components/button";
import { spacePackagePermission } from "@appstrate/core/permissions";
import { $api } from "../api/client";
import { DetailBar } from "../components/detail-bar";
import { TextSkeleton } from "../components/loading-skeletons";
import { ErrorState, ResourceErrorState } from "../components/page-states";
import { AddressStep } from "../components/integration-wizard/address-step";
import { ReviewStep } from "../components/integration-wizard/review-step";
import { ConnectStep } from "../components/integration-wizard/connect-step";
import { ToolsStep } from "../components/integration-wizard/tools-step";
import {
  WizardProgress,
  WizardSection,
  type WizardStepId,
} from "../components/integration-wizard/wizard-section";
import { defaultIntegrationManifest } from "../components/agent-editor/utils";
import { useAuth } from "../hooks/use-auth";
import { useOrg } from "../hooks/use-org";
import { usePermissions } from "../hooks/use-permissions";
import { useCreatePackage } from "../hooks/use-mutations";
import {
  usePackageActivationFlow,
  type PackageActivationFlow,
} from "../components/package-audience/use-package-activation-flow";
import { PendingButton } from "@/components/app-ui/pending-button";
import { RoleLimitNotice } from "../components/role-limit-notice";
import { usePackageDetail } from "../hooks/use-packages";
import { useIntegrationDetail, type IntegrationDetailWire } from "../hooks/use-integrations";
import { encodeIconDataUri } from "../lib/icon-image";
import { agentCreationWithIntegrationPath } from "../lib/creation-handoff";
import { packageDetailPath } from "../lib/package-paths";
import { ACTIVATION_REFUSAL_KEY } from "../lib/catalogue-gates";
import {
  integrationCreationManifest,
  integrationWizardStep,
  isRemoteSource,
  toolsPublishVersion,
  type DiscoveryResult,
  type IntegrationWizardStep,
  wizardCreateBody,
  wizardResumePath,
  type WizardEdits,
} from "../lib/integration-wizard";

const PROGRESS: Record<IntegrationWizardStep, WizardStepId | null> = {
  notRemote: null,
  inactive: null,
  connect: "connect",
  tools: "tools",
  ready: null,
};

export function IntegrationFromMcpUrlPage() {
  const { t } = useTranslation(["agents", "settings"]);
  const [params] = useSearchParams();
  const packageId = params.get("package");
  return (
    <div className="flex flex-col gap-6">
      <DetailBar
        title={t("integrationWizard.title")}
        trail={[{ label: t("integrations.title", { ns: "settings" }), href: "/integrations" }]}
      />
      {packageId ? (
        <ExistingPackageWizard key={packageId} packageId={packageId} />
      ) : (
        <NewIntegrationWizard />
      )}
    </div>
  );
}

interface Review {
  result: DiscoveryResult;
  edits: WizardEdits;
  icon: string | undefined;
}

/** Before the package exists: the address and the review. Nothing is stored. */
function NewIntegrationWizard() {
  const { t } = useTranslation("agents");
  const { user } = useAuth();
  const { currentOrg } = useOrg();
  const [url, setUrl] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const analysis = $api.useMutation("post", "/api/integrations/discover", {
    meta: { errorHandledByCaller: true },
  });
  const create = useCreatePackage("integration");
  // « Continuer en configuration manuelle » creates the package as the creation dialog does, then opens it.
  const [manual, setManual] = useState(false);

  // While a creation is in flight nothing it was built from may change: its controls are disabled.
  const changeUrl = (next: string) => {
    if (create.isPending) return;
    setUrl(next);
    setReview(null);
    analysis.reset();
    create.reset();
  };

  // Per call: `analysis.reset()` on an edit detaches the request, so a stale answer never lands.
  const analyse = () => {
    analysis.mutate(
      { body: { url: url.trim() } },
      {
        onSuccess: (result) => {
          const { display_name, name, icon } = result.manifest;
          setReview({ result, edits: { display_name, name }, icon });
          // A raster the manifest does not take as is is re-encoded; it lands only on this result.
          if (!result.manifest.icon && result.icon_source) {
            void encodeIconDataUri(result.icon_source)
              .then((icon) =>
                setReview((current) =>
                  current?.result === result && !current.icon ? { ...current, icon } : current,
                ),
              )
              .catch(() => {});
          }
        },
      },
    );
  };

  const accepted = (current: Review) =>
    integrationCreationManifest(
      defaultIntegrationManifest(currentOrg?.slug, user?.email),
      current.result.manifest,
      current.edits,
      current.icon,
    );

  // Rendered, not a mutate callback: a re-render during the request cannot lose the package.
  if (create.data) {
    const created = create.data.id;
    const to = manual ? packageDetailPath("integration", created) : wizardResumePath(created);
    return <Navigate to={to} replace />;
  }

  return (
    <>
      <WizardProgress current={review ? "review" : "address"} />
      <AddressStep
        url={url}
        onUrlChange={changeUrl}
        onSubmit={analyse}
        pending={analysis.isPending}
        disabled={create.isPending}
        error={analysis.error}
      />
      {review && (
        <ReviewStep
          result={review.result}
          edits={review.edits}
          onEditsChange={(edits) => {
            if (create.isPending) return;
            setReview({ ...review, edits });
            create.reset();
          }}
          icon={review.icon}
          creating={create.isPending ? (manual ? "manual" : "guided") : null}
          createError={create.error}
          onCreate={() => {
            if (create.isPending) return;
            setManual(false);
            create.mutate(wizardCreateBody(accepted(review), "guided"));
          }}
          onManual={() => {
            if (create.isPending) return;
            setManual(true);
            create.mutate(wizardCreateBody(accepted(review), "manual"));
          }}
        />
      )}
      <div>
        <Button variant="outline" render={<Link to="/integrations" />}>
          {t("btn.cancel", { ns: "common" })}
        </Button>
      </div>
    </>
  );
}

/**
 * Once the package exists: the step it is at, read from it. Owns the « Accès » dialog of the
 * inactive step's « Activer »: the step leaves once the integration runs, and a partial-save
 * refusal needs the dialog to outlive it.
 */
function ExistingPackageWizard({ packageId }: { packageId: string }) {
  const { t } = useTranslation("agents");
  const draft = usePackageDetail("integration", packageId);
  const integration = useIntegrationDetail(packageId);
  const activation = usePackageActivationFlow(packageId, {
    enabled: integration.data?.active === false,
  });

  if (draft.isLoading || integration.isLoading) return <TextSkeleton lines={6} />;
  const error = integration.error ?? draft.error;
  if (error) return <ResourceErrorState error={error} />;
  if (!draft.data || !integration.data) return <ErrorState />;

  const detail = integration.data;
  const manifest = detail.manifest as Record<string, unknown>;
  const published = (draft.data.version_count ?? 0) > 0;
  const step = integrationWizardStep({
    remote: isRemoteSource(manifest),
    active: detail.active,
    published,
    connection: detail.proxy_connection.status,
    connected:
      detail.auths.length === 0 || detail.auths.some((auth) => auth.connections.length > 0),
  });
  const version = toolsPublishVersion({
    published,
    publishedVersion: detail.manifest.version,
    draftVersion: draft.data.manifest?.version,
  });
  const detailPath = packageDetailPath("integration", packageId);
  const name = detail.display_name;

  return (
    <>
      <WizardProgress current={PROGRESS[step]} />
      {step !== "ready" && step !== "notRemote" && (
        <p className="text-muted-foreground text-sm">
          {published
            ? t("integrationWizard.resume.published", { name, version: detail.manifest.version })
            : t("integrationWizard.resume.draft", { name })}
        </p>
      )}
      {step === "notRemote" && (
        <WizardSection
          title={t("integrationWizard.notRemote.title")}
          description={t("integrationWizard.notRemote.description", { name })}
        >
          <div>
            <Button render={<Link to={detailPath} />}>{t("integrationWizard.open")}</Button>
          </div>
        </WizardSection>
      )}
      {step === "inactive" && <InactiveStep flow={activation} name={name} />}
      {step === "connect" && <ConnectStep packageId={packageId} detail={detail} />}
      {step === "tools" &&
        (version ? (
          <ToolsStep
            packageId={packageId}
            draft={draft.data}
            version={version}
            published={published}
          />
        ) : (
          <ErrorState />
        ))}
      {step === "ready" && (
        <ReadyStep packageId={packageId} detail={detail} detailPath={detailPath} />
      )}
      {step !== "ready" && step !== "notRemote" && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" render={<Link to="/integrations" />}>
            {t("integrationWizard.resume.later")}
          </Button>
          <Button variant="ghost" render={<Link to={detailPath} />}>
            {t("integrationWizard.open")}
          </Button>
        </div>
      )}
      {activation.dialog}
    </>
  );
}

/** What switching an integration on in a space asks of the role there. */
const INTEGRATION_ACTIVATE = [spacePackagePermission("integration", "activate")];

/**
 * Switched off in this space: no call reaches it, so nothing past this step can be done here.
 * Without the activation permission the role refuses; holding it, the server's verdict says why.
 */
function InactiveStep({ flow, name }: { flow: PackageActivationFlow; name: string }) {
  const { t } = useTranslation("agents");
  const { can } = usePermissions();
  // The integration page's own activation: offered only where the route would accept it.
  const { mayActivate, activate, pending, refusal } = flow;
  return (
    <WizardSection
      title={t("integrationWizard.inactive.title")}
      description={t("integrationWizard.inactive.description", { name })}
    >
      {mayActivate ? (
        <div>
          <PendingButton
            type="button"
            onClick={() => activate()}
            pending={pending}
            data-testid="integration-wizard-activate"
          >
            {t("integrationWizard.inactive.activate")}
          </PendingButton>
        </div>
      ) : !INTEGRATION_ACTIVATE.some(can) ? (
        <RoleLimitNotice
          refusal={{
            refusal: "agents:integrationWizard.inactive.noPermission",
            needs: INTEGRATION_ACTIVATE,
          }}
        />
      ) : (
        refusal && (
          <RoleLimitNotice>{t(ACTIVATION_REFUSAL_KEY[refusal], { ns: "common" })}</RoleLimitNotice>
        )
      )}
    </WizardSection>
  );
}

function ReadyStep({
  packageId,
  detail,
  detailPath,
}: {
  packageId: string;
  detail: IntegrationDetailWire;
  detailPath: string;
}) {
  const { t } = useTranslation("agents");
  const { can } = usePermissions();
  return (
    <WizardSection
      title={t("integrationWizard.ready.title")}
      description={t(
        detail.proxy_connection.status === "not_required"
          ? "integrationWizard.ready.descriptionNoConnection"
          : "integrationWizard.ready.description",
        { name: detail.display_name, version: detail.manifest.version },
      )}
    >
      <p className="text-sm">
        {t(
          detail.allow_undeclared_tools
            ? "integrationWizard.ready.trusted"
            : "integrationWizard.ready.reviewed",
        )}
      </p>
      {detail.proxy_connection.status === "must_choose" && (
        <p className="text-muted-foreground text-sm">{t("integrationWizard.ready.mustChoose")}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {/* The agent creation hand-off; it opens only for a caller who may create one. */}
        {can("agents:write") && (
          <Button render={<Link to={agentCreationWithIntegrationPath(packageId)} />}>
            {t("integrationWizard.ready.useInAgent")}
          </Button>
        )}
        <Button variant="outline" render={<Link to={detailPath} />}>
          {t("integrationWizard.ready.open")}
        </Button>
      </div>
    </WizardSection>
  );
}
