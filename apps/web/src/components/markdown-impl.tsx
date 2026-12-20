// SPDX-License-Identifier: Apache-2.0

import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { EXTERNAL_LINK_PROPS, isInAppHref } from "@appstrate/ui/transcript/transcript-links";
import { LinkContent, RemoteImageLink } from "@appstrate/ui/transcript/remote-image-link";

const remarkPlugins = [remarkGfm, remarkBreaks];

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

/** Text a model wrote: its images are links, never loaded. */
const transcriptComponents: Components = {
  ...components,
  img: ({ src, alt }) => (
    <RemoteImageLink src={typeof src === "string" ? src : undefined} alt={alt} />
  ),
};

interface MarkdownProps {
  children: string;
  className?: string;
  inert?: boolean;
  /** Text a model wrote: no image is fetched, it is drawn as a link to it. */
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

export function Markdown({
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
        allowedElements={inert ? previewElements : undefined}
        unwrapDisallowed={inert}
        skipHtml={inert}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
