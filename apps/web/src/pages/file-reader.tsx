// SPDX-License-Identifier: Apache-2.0

/**
 * The file reader (`/o/:org/s/:space/files/:fileId`): one file, full page, in the isolated frame of
 * `FileViewer`. It is the one place a file opens: every list (the Fichiers gallery, a run's files)
 * links each row here. The address is the scope: in a space the file is read there, under
 * « Tous les espaces » through the organization's endpoint, which finds the file's own space, and
 * the page names it and offers « Ouvrir dans l'espace ».
 *
 * Every failure reads the same, so the page never tells a file that does not
 * exist from one the caller may not read.
 */

import { useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { ArrowUpRight, SearchX, ShieldAlert } from "lucide-react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { MimeIcon } from "@appstrate/ui/components/mime-icon";
import { DetailBar } from "../components/detail-bar";
import { BAR_SPACE, BAR_TILE_CLASS } from "../lib/detail-bar";
import { FileArtifact } from "../components/file-artifact";
import { HeaderActionButton } from "../components/header-action-button";
import { EmptyState } from "../components/page-states";
import { FILE_READER_FRAME, FileReaderSkeleton } from "../components/loading-skeletons";
import { SpaceNameOf } from "../components/space-name";
import { useHereSpaceId } from "../hooks/use-spans-spaces";
import { useFile } from "../hooks/use-files";
import { useOrgSlug, useStudioPath } from "../hooks/use-scope";
import { TOOLBAR_PHONE_ICON, TOOLBAR_PHONE_LABEL } from "../lib/toolbar-button";
import { fileRest, isSpaceId, studioPath } from "../lib/addresses";

export function FileReaderPage() {
  const { fileId = "" } = useParams();
  const { t } = useTranslation(["files", "common"]);
  const navigate = useNavigate();
  const org = useOrgSlug();
  const hereSpaceId = useHereSpaceId();
  const studio = useStudioPath();
  const { data: file, error } = useFile(fileId);

  const unavailable = <EmptyState icon={SearchX} message={t("reader.unavailable")} />;
  if (error && !file) return unavailable;
  if (!file) return <FileReaderSkeleton />;
  // A file the page cannot address in its own space (a space id the grammar refuses, no
  // organization in the address) reads as unavailable, like every other failure.
  const fileSpace = isSpaceId(file.spaceId) ? file.spaceId : null;
  if (!org || !fileSpace) return unavailable;

  // The address names another space than the file's (every space): reopening the file in its own
  // is the one move that changes something.
  const elsewhere = fileSpace !== hereSpaceId;
  const ownAddress = studioPath({ org, space: fileSpace }, fileRest(fileId));
  const openInSpace = () => navigate(ownAddress);

  return (
    <div className="flex flex-col gap-4">
      <DetailBar
        title={file.name}
        icon={
          <span className={BAR_TILE_CLASS}>
            <MimeIcon mime={file.mime} name={file.name} className="size-4" />
          </span>
        }
        trail={[{ label: t("common:nav.files"), href: studio("files") }]}
        spaces={elsewhere ? <SpaceNameOf spaceId={file.spaceId} {...BAR_SPACE} /> : undefined}
        actions={
          elsewhere && (
            <HeaderActionButton
              className={TOOLBAR_PHONE_ICON}
              onClick={openInSpace}
              title={t("reader.openInSpace")}
            >
              <ArrowUpRight />
              <span className={TOOLBAR_PHONE_LABEL}>{t("reader.openInSpace")}</span>
            </HeaderActionButton>
          )
        }
      />
      {file.preview_kind === "html" && (
        <Alert variant="warning" icon={ShieldAlert}>
          <AlertDescription>{t("reader.htmlNotice")}</AlertDescription>
        </Alert>
      )}
      <FileArtifact
        fileId={fileId}
        file={file}
        isLoading={false}
        error={null}
        showName={false}
        openInNewTab={false}
        className={FILE_READER_FRAME}
      />
    </div>
  );
}
