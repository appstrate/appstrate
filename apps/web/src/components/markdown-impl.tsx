// SPDX-License-Identifier: Apache-2.0

import { memo, useContext, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
  type UrlTransform,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { parseFileUri } from "@appstrate/core/file-uri";
import { cn } from "@appstrate/ui/cn";
import {
  TranscriptFilesContext,
  type TranscriptFile,
} from "@appstrate/ui/transcript/transcript-files";
import { EXTERNAL_LINK_PROPS, isInAppHref } from "@appstrate/ui/transcript/transcript-links";
import { LinkContent, RemoteImageLink } from "@appstrate/ui/transcript/remote-image-link";

/** The deepest nesting drawn: every pass over the tree recurses, and thousands of `>` overflow the stack. */
const MAX_DEPTH = 100;

interface TreeNode {
  type: string;
  value?: string;
  children?: TreeNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** What is nested deeper than {@link MAX_DEPTH} is left as it is written. */
const remarkMaxDepth = () => (tree: TreeNode, file: { value: unknown }) => {
  const pending: [TreeNode, number][] = [[tree, 0]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [node, depth] = next;
    if (depth === MAX_DEPTH && node.children) {
      node.type = "text";
      node.value = String(file.value).slice(node.position?.start.offset, node.position?.end.offset);
      delete node.children;
    }
    for (const child of node.children ?? []) pending.push([child, depth + 1]);
  }
};

const remarkPlugins = [remarkMaxDepth, remarkGfm, remarkBreaks];

const components: Components = {
  // `node` is react-markdown's syntax tree node: not a DOM attribute.
  a: ({ node: _node, href, children, ...props }) => {
    return (
      <a href={href} {...(isInAppHref(href) ? {} : EXTERNAL_LINK_PROPS)} {...props}>
        <LinkContent>{children}</LinkContent>
      </a>
    );
  },
};

/** A stored file's address is kept for {@link transcriptComponents}; every other URL is filtered as usual. */
const urlTransform: UrlTransform = (url, key) =>
  key === "href" && parseFileUri(url) ? url : defaultUrlTransform(url);

/** What holds no file's name to open: a link, which is a control already, and a block of code. */
function NoFile({ children }: { children?: ReactNode }) {
  return <TranscriptFilesContext value={null}>{children}</TranscriptFilesContext>;
}

/** Opens a file from the text: the text it stands in, underlined, without the base `button` look. */
function FileButton({
  file: { id, name, spaceId },
  className,
  children,
}: {
  file: TranscriptFile;
  className?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("chat");
  const files = useContext(TranscriptFilesContext);
  return (
    <button
      type="button"
      // Named by its own text, which the reader sees; the file it opens is its description.
      title={t("file.previewOf", { name: name || t("file.unnamed") })}
      onClick={() => files?.open({ id, name, spaceId })}
      className={cn(
        "focus-visible:ring-ring inline-block max-w-full cursor-pointer rounded-sm text-left text-[length:inherit] leading-[inherit] text-inherit underline underline-offset-2 outline-none focus-visible:ring-2",
        className,
      )}
    >
      {children}
    </button>
  );
}

/**
 * Inline code that is a file's name opens it. Markdown makes a code element only once its closing
 * backtick arrived: a name being written never opens the file its first letters name.
 */
const TranscriptCode: Components["code"] = ({ node: _node, children, ...props }) => {
  const files = useContext(TranscriptFilesContext);
  const file = typeof children === "string" ? files?.named(children) : undefined;
  const code = <code {...props}>{children}</code>;
  return file ? <FileButton file={file}>{code}</FileButton> : code;
};

/** A link to a stored file, by id: one the list does not hold opens too, the host answers for it. */
function FileLink({ id, children }: { id: string; children?: ReactNode }) {
  const files = useContext(TranscriptFilesContext);
  if (!files) return children;
  const listed = files.byId(id);
  // A link written without a text (`[](appfile://…)`, or only spaces) shows the file's name.
  const text = typeof children === "string" ? children.trim() : children;
  const content = text || listed?.name;
  if (!content) return null;
  const file = listed ?? { id, name: typeof text === "string" ? text : "" };
  return (
    <FileButton file={file} className="text-primary font-medium">
      <NoFile>
        <LinkContent>{content}</LinkContent>
      </NoFile>
    </FileButton>
  );
}

/**
 * Any page opens in a new tab, the app's too: the thread stays where its reader is. An address the
 * filter emptied leaves its text.
 */
const TranscriptLink: Components["a"] = ({ node: _node, href, children, ...props }) => {
  if (!href) return children;
  const fileId = parseFileUri(href);
  if (fileId) return <FileLink id={fileId}>{children}</FileLink>;
  return (
    <a {...props} href={href} {...(href.startsWith("#") ? {} : EXTERNAL_LINK_PROPS)}>
      <NoFile>
        <LinkContent>{children}</LinkContent>
      </NoFile>
    </a>
  );
};

/**
 * Text a model wrote: it opens the files of its thread, and its images are links, never loaded.
 * At module scope: a component made at each render would mount every link anew at each character.
 */
const transcriptComponents: Components = {
  a: TranscriptLink,
  code: TranscriptCode,
  pre: ({ node: _node, children, ...props }) => (
    <pre {...props}>
      <NoFile>{children}</NoFile>
    </pre>
  ),
  img: ({ src, alt }) => (
    <RemoteImageLink src={typeof src === "string" ? src : undefined} alt={alt} />
  ),
};

interface MarkdownProps {
  children: string;
  className?: string;
  inert?: boolean;
  /** Text a model wrote ({@link transcriptComponents}): no image is fetched, it is drawn as a link to it. */
  noRemoteImages?: boolean;
  /** The prose classes (`markdown.tsx` resolves the default). */
  prose: string;
}

const previewElements = [
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "strong",
  "em",
  "del",
  "code",
  "pre",
  "blockquote",
  "hr",
  "br",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
];

/** Memoized: beside a text being typed, those already written are not parsed again. */
export const Markdown = memo(function Markdown({
  children,
  className,
  inert = false,
  noRemoteImages = false,
  prose,
}: MarkdownProps) {
  return (
    <div className={`${prose} ${className ?? ""}`}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        components={noRemoteImages ? transcriptComponents : components}
        urlTransform={noRemoteImages ? urlTransform : undefined}
        allowedElements={inert ? previewElements : undefined}
        unwrapDisallowed={inert}
        skipHtml={inert}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
});
