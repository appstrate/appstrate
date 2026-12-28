// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useFile } from "../../hooks/use-files";
import { useCurrentOrgId, useCurrentSpaceId } from "../../hooks/use-scope";
import { otherSpaceFileContext } from "../../lib/file-link";
import { localViewableFile } from "../../lib/files";
import { FileArtifact } from "../file-artifact";
import { PanelPage, type PanelNav } from "./panel-page";

export interface StoredPanelFile {
  id: string;
  name: string;
  /** The file's space when it is not the working one (a conversation's file elsewhere). */
  spaceId?: string;
}

/** Opens a stored file on a page of the panel. */
export type OpenFile = (file: StoredPanelFile) => void;

/** A file picked in the composer, not yet sent: the browser's copy behind an object URL. */
export interface LocalPanelFile {
  local: File;
  url: string;
}

export type PanelFile = StoredPanelFile | LocalPanelFile;

/** A page's file: its own header and body fill the page, without a frame of their own. */
const FILE_CLASS = "h-full rounded-none border-0";

function StoredFile({ file }: { file: StoredPanelFile }) {
  const { t } = useTranslation("chat");
  const orgId = useCurrentOrgId();
  const currentSpaceId = useCurrentSpaceId();
  const { data, isLoading, error } = useFile(
    file.id,
    otherSpaceFileContext(file.spaceId, orgId, currentSpaceId),
    { spanning: !file.spaceId },
  );

  return (
    <FileArtifact
      fileId={file.id}
      file={data}
      isLoading={isLoading}
      error={error}
      // The name it was opened under may be a link's text: its own replaces it once read.
      fallbackName={data?.name || file.name || t("context.file.untitled")}
      className={FILE_CLASS}
    />
  );
}

/** A file picked in the composer: the browser's own copy, nothing to fetch. */
function LocalFile({ file }: { file: LocalPanelFile }) {
  const { t } = useTranslation("chat");
  const viewable = localViewableFile(file.local, file.url);
  return (
    <FileArtifact
      fileId={viewable.id}
      file={viewable}
      isLoading={false}
      error={null}
      fallbackName={file.local.name || t("context.file.untitled")}
      className={FILE_CLASS}
    />
  );
}

/** A file on a page of a side panel. */
export function FilePage({ file, nav }: { file: PanelFile; nav: PanelNav }) {
  return (
    <PanelPage nav={nav} wide>
      {"local" in file ? <LocalFile file={file} /> : <StoredFile file={file} />}
    </PanelPage>
  );
}
