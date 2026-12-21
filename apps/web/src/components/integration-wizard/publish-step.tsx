// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ChevronDown } from "lucide-react";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { isUnauthenticatedIntegration } from "@appstrate/core/integration";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import { CheckboxField } from "@/components/app-ui/checkbox-field";
import { PendingButton } from "@/components/app-ui/pending-button";
import { client } from "../../api/client";
import { ApiError } from "../../api/errors";
import { RoleLimitNotice } from "../role-limit-notice";
import { DiscoveryWarnings } from "../integration-editor/discovery-warnings";
import { usePermissions } from "../../hooks/use-permissions";
import { useUpdatePackage } from "../../hooks/use-mutations";
import { useCreateVersion, type Versioned } from "../../hooks/use-packages";
import { errorMessage } from "../../lib/mutation-error";
import { packageRest } from "../../lib/addresses";
import { docsChoice, wizardPublishBody } from "../../lib/integration-wizard";
import { WizardSection } from "./wizard-section";
import { useStudioPath, useCurrentSpaceId, useCurrentOrgId } from "../../hooks/use-scope";
import { scopeHeader } from "../../lib/scoping-headers";

/** What publishing asks of the role in the package's home. */
const INTEGRATION_WRITE = ["integrations:write"] as const;

/**
 * One save and one publish: the draft's first version, or the next. No tool is declared here: the
 * page reads the server's own listing once the version is published (`onPublished`).
 */
export function PublishStep({
  packageId,
  draft,
  version,
  published,
  onPublished,
}: {
  packageId: string;
  /** The package's working copy, saved under its `ETag`. */
  draft: Versioned<OrgPackageItemDetail>;
  /** The version published. */
  version: string;
  /** A version is already published: the draft's other changes ship with this one. */
  published: boolean;
  /** Called once per version published, before the page leaves this step. */
  onPublished: () => void;
}) {
  const { t } = useTranslation("agents");
  return (
    <WizardSection
      title={t("integrationWizard.publish.title")}
      description={t("integrationWizard.publish.description")}
    >
      {/* The save is a write in the package's home space, the server's verdict on the draft. */}
      {!draft.home_writable ? (
        // Refused by the role where the home is one of the reader's spaces; a home out of their
        // reach keeps the sentence naming who may publish.
        <RoleLimitNotice
          refusal={{
            refusal: "agents:integrationWizard.publish.roleLimit",
            needs: INTEGRATION_WRITE,
            spaceId: draft.home_space_id,
          }}
        >
          {t("integrationWizard.publish.notWritable")}
        </RoleLimitNotice>
      ) : (
        <PublishFlow
          packageId={packageId}
          draft={draft}
          version={version}
          published={published}
          onPublished={onPublished}
        />
      )}
    </WizardSection>
  );
}

function PublishFlow({
  packageId,
  draft,
  version,
  published,
  onPublished,
}: {
  packageId: string;
  draft: Versioned<OrgPackageItemDetail>;
  version: string;
  published: boolean;
  onPublished: () => void;
}) {
  const studio = useStudioPath();
  const { can } = usePermissions();
  const orgId = useCurrentOrgId();
  const spaceId = useCurrentSpaceId();
  const mayRead =
    isUnauthenticatedIntegration(draft.manifest ?? {}) || can("credential-proxy:call-own");
  // The server's identity and instructions, best effort (the wizard offers no connection choice,
  // so a `must_choose_connection` refusal proposes nothing): a refusal or a failure only means
  // nothing is proposed, never that the publish is blocked. Each attempt is a call the journal
  // records, so it is not retried behind the user's back.
  const identity = useQuery({
    queryKey: ["integration-server-identity", orgId, spaceId, packageId],
    queryFn: async () => {
      const { data } = await client.POST("/api/integrations/{packageId}/discover", {
        params: { path: { packageId }, header: scopeHeader({ spaceId }) },
        body: {},
      });
      return data!;
    },
    enabled: mayRead,
    staleTime: Infinity,
    retry: false,
  });
  const proposal = identity.data;
  const [includeDocs, setIncludeDocs] = useState(true);
  // Whether a save of THIS session wrote `INTEGRATION.md`: only that file is ever deleted.
  const [docsWritten, setDocsWritten] = useState(false);
  // Set once the draft is saved: a failed publish is retried alone, on that save.
  const [saved, setSaved] = useState<{ etag: string | null }>();
  // Read when the step opens: our own save sets it afterwards.
  const [unarchivedAtMount] = useState(draft.has_unarchived_changes === true);
  // A publish refused because the draft moved after our save: the next submit saves it again.
  const [draftMoved, setDraftMoved] = useState(false);
  const update = useUpdatePackage("integration", packageId);
  const publish = useCreateVersion("integration", packageId);
  // A changed choice is no longer the save a failed publish would retry: the next submit saves it.
  const unsave = () => {
    setSaved(undefined);
    setDraftMoved(false);
    publish.reset();
  };

  const submit = async () => {
    try {
      let etag = saved?.etag;
      if (!saved) {
        const docs = docsChoice({
          include: includeDocs,
          instructions: proposal?.instructions ?? null,
          written: docsWritten,
        });
        const result = await update.mutateAsync({
          etag: draft.etag ?? "",
          body: wizardPublishBody(draft.manifest ?? {}, {
            version,
            ...(proposal ? { proposed: proposal.manifest } : {}),
            instructions: docs.instructions,
            removeDocs: docs.removeDocs,
          }),
        });
        etag = result.etag;
        setSaved({ etag });
        setDocsWritten(docs.written);
        setDraftMoved(false);
      }
      try {
        await publish.mutateAsync({ version, etag });
      } catch (err) {
        // That save is not the draft any more (the hook re-reads it): save again on the next submit.
        if (err instanceof ApiError && err.code === "precondition_failed") {
          setSaved(undefined);
          setDraftMoved(true);
        }
        throw err;
      }
      onPublished();
    } catch {
      // Said inline from the mutation that failed.
    }
  };

  return (
    <PublishForm
      proposal={proposal ?? null}
      includeDocs={includeDocs}
      onIncludeDocsChange={(next) => {
        setIncludeDocs(next);
        unsave();
      }}
      // Changes held at mount may be files the step cannot see, or an earlier save of its own: the
      // whole draft is published, so the step warns.
      otherDraftChanges={published && unarchivedAtMount}
      detailPath={studio(packageRest("integration", packageId))}
      version={version}
      onSubmit={() => void submit()}
      // Published, the button stays busy until the page reads the version and leaves this step: a
      // second click would publish again.
      pending={update.isPending || publish.isPending || publish.isSuccess}
      saveError={update.error}
      publishError={saved ? publish.error : null}
      draftMoved={draftMoved}
    />
  );
}

/** What the publication writes besides the version, and its button. */
export function PublishForm({
  proposal,
  includeDocs,
  onIncludeDocsChange,
  version,
  onSubmit,
  pending,
  saveError,
  publishError,
  draftMoved = false,
  otherDraftChanges,
  detailPath,
}: {
  /** The server's identity read, when it answered: its instructions and warnings. */
  proposal: { instructions: string | null; warnings: { code: string; message: string }[] } | null;
  includeDocs: boolean;
  onIncludeDocsChange: (include: boolean) => void;
  version: string;
  onSubmit: () => void;
  pending: boolean;
  saveError: unknown;
  /** The draft was saved but its version not published. */
  publishError: unknown;
  /** The publish found the draft changed since the save: the next submit saves it again. */
  draftMoved?: boolean;
  /** The draft already differs from the published version: those changes are published too. */
  otherDraftChanges: boolean;
  detailPath: string;
}) {
  const { t } = useTranslation("agents");
  return (
    <div className="flex flex-col gap-4">
      {proposal && <DiscoveryWarnings warnings={proposal.warnings} />}
      {proposal?.instructions && (
        <div className="flex flex-col gap-2">
          <CheckboxField
            id="integration-wizard-docs"
            disabled={pending}
            checked={includeDocs}
            onCheckedChange={(checked) => onIncludeDocsChange(checked === true)}
            label={t("integrationWizard.publish.docs")}
          />
          <Collapsible>
            <CollapsibleTrigger
              render={<Button type="button" variant="ghost" size="sm" className="group" />}
            >
              <ChevronDown className="transition-transform group-data-panel-open:rotate-180" />
              {t("integrationWizard.publish.docsPreview")}
            </CollapsibleTrigger>
            <CollapsibleContent>
              <pre className="bg-muted mt-2 max-h-80 overflow-auto rounded-md p-3 text-xs">
                <span className="whitespace-pre-wrap">{proposal.instructions}</span>
              </pre>
            </CollapsibleContent>
          </Collapsible>
        </div>
      )}
      <div className="border-border flex flex-col gap-3 border-t pt-4">
        {otherDraftChanges && (
          <Alert variant="warning" data-testid="integration-wizard-draft-changes">
            <AlertDescription>
              {t("integrationWizard.publish.otherDraftChanges", { version })}{" "}
              <Link className="underline underline-offset-4" to={detailPath}>
                {t("integrationWizard.publish.reviewDraft")}
              </Link>
            </AlertDescription>
          </Alert>
        )}
        {saveError != null && (
          <p role="alert" className="text-destructive text-sm">
            {errorMessage(saveError)}
          </p>
        )}
        {draftMoved && (
          <p
            role="alert"
            className="text-destructive text-sm"
            data-testid="integration-wizard-draft-moved"
          >
            {t("integrationWizard.publish.draftMoved", { version })}
          </p>
        )}
        {publishError != null && (
          <p role="alert" className="text-destructive text-sm">
            {t("integrationWizard.publish.publishFailed", { version })} {errorMessage(publishError)}
          </p>
        )}
        <div>
          <PendingButton
            type="button"
            onClick={onSubmit}
            pending={pending}
            data-testid="integration-wizard-publish"
          >
            {publishError != null
              ? t("integrationWizard.publish.retryPublish", { version })
              : t("integrationWizard.publish.submit", { version })}
          </PendingButton>
        </div>
      </div>
    </div>
  );
}
