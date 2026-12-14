// SPDX-License-Identifier: Apache-2.0

/**
 * Preview panel for one file of a package artifact.
 *
 * SOURCE ONLY: every file (HTML, SVG, Markdown, JSON) is shown as text in a read-only Monaco,
 * never injected, framed or navigated to. The download builds a blob URL pinned to an inert MIME
 * type and handed straight to `<a download>`, so it never reaches the renderer. Why: the bytes are
 * author-controlled and served from the platform origin (guard:
 * `components/test/package-file-preview-security.test.ts`), and this surface exists to show what
 * the artifact CONTAINS (frontmatter, exact whitespace). A "Rendu / Source" toggle would be a
 * product call, not a safety one (`shared-header.tsx` renders Markdown without `rehype-raw`).
 */

import { Card } from "@appstrate/ui/components/card";
import { useTranslation } from "react-i18next";
import { FileWarning } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { formatBytes } from "../../lib/format-bytes";
import { PACKAGE_FILE_INLINE_MAX_BYTES } from "@appstrate/core/package-files";
import { CodeEditor } from "../monaco";
import { EditorSkeleton } from "../loading-skeletons";
import { ErrorState } from "../page-states";
import {
  baseName,
  languageForPath,
  previewBlockReason,
  type PackageFileEntry,
} from "../../lib/package-file-tree";
import { usePackageFile } from "./use-package-file";

interface PackageFileSourceProps {
  /** Target of the tree's `aria-controls` — see `FileTree`'s `controlsId`. */
  id: string;
  packageId: string | undefined;
  version: string | undefined;
  entry: PackageFileEntry;
  className?: string;
}

/**
 * The source's height: the frame's height below the sheet's header, tabs and the pane's own band
 * (a page, not a dialog's box), never under the 520 px a small viewport keeps. The tree beside it
 * stretches to the same row; the loading box is as tall.
 */
const FILE_SOURCE_HEIGHT = "max(520px, calc(100svh - 16rem))";

export function PackageFileSource({
  id,
  packageId,
  version,
  entry,
  className,
}: PackageFileSourceProps) {
  const { t } = useTranslation("agents");
  const { text, isLoading, isError } = usePackageFile(packageId, version, entry);
  // The whole verdict comes from the lib — this component holds no rule of its own.
  const blocked = previewBlockReason(entry);

  return (
    // Named after the file: a landmark reached from the tree must say which file is in it.
    <Card
      id={id}
      role="region"
      aria-label={entry.path}
      className={cn("flex min-w-0 flex-col", className)}
    >
      {blocked ? (
        <div className="text-muted-foreground flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
          <FileWarning className="size-10 opacity-40" aria-hidden />
          <p className="font-mono text-sm">{baseName(entry.path)}</p>
          <p className="text-xs">
            {t("files.mediaKind", {
              kind:
                entry.media_kind === "binary"
                  ? t("files.mediaKindBinary")
                  : t("files.mediaKindText"),
            })}
          </p>
          <p className="text-sm">
            {blocked === "binary"
              ? t("files.notPreviewableBinary")
              : t("files.notPreviewableTooLarge", {
                  limit: formatBytes(PACKAGE_FILE_INLINE_MAX_BYTES),
                })}
          </p>
        </div>
      ) : isError ? (
        <ErrorState />
      ) : isLoading || text === undefined ? (
        <EditorSkeleton height={FILE_SOURCE_HEIGHT} />
      ) : (
        // No `path` prop on purpose: it creates one Monaco model per URI, and the singleton only
        // disposes the current one, so browsing a 200-file artifact would retain 200 models.
        <CodeEditor
          height={FILE_SOURCE_HEIGHT}
          language={languageForPath(entry.path)}
          value={text}
          options={{
            readOnly: true,
            ariaLabel: entry.path,
            quickSuggestions: false,
            suggestOnTriggerCharacters: false,
            wordBasedSuggestions: "off",
            largeFileOptimizations: true,
            wordWrap: "on",
            padding: { top: 16, bottom: 16 },
          }}
        />
      )}
    </Card>
  );
}
