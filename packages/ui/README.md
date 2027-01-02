# @appstrate/ui

The React components the Appstrate dashboard (`apps/web`) and the chat
(`@appstrate/module-chat`) share, so that the same thing looks and behaves the same in both: shadcn/ui
components on Base UI, forms built from a JSON schema, and the transcript of a run or conversation.

## Install

A private workspace package:

```jsonc
// package.json
"dependencies": { "@appstrate/ui": "workspace:*" }
```

It ships TypeScript sources with no build step: the consumer's bundler compiles them. Its peer
dependencies are listed in `package.json` (React 19, RJSF 6, `lucide-react`,
`@tanstack/react-virtual`, `@appstrate/core`).

## Schema forms

```tsx
import { SchemaForm } from "@appstrate/ui/schema-form";

<SchemaForm
  ref={formRef}
  wrapper={manifest.input}
  formData={values}
  files={files}
  labels={labels}
  onChange={(e) => setValues(e.formData)}
  onSubmit={(e) => submit(e.formData)}
/>;
```

- The form draws no submit button. Submit it from your own button through the ref.
- Pass translated strings in `labels`. The defaults are English.
  `apps/web/src/hooks/use-schema-form-labels.ts` is the dashboard's i18next bridge.
- `files` is what its file fields have of the page: the upload, what is known of the file at an address,
  the words (`apps/web/src/hooks/use-file-host.ts` is the dashboard's).

## Exports

| Subpath           | Content                                                                             |
| ----------------- | ----------------------------------------------------------------------------------- |
| `./components/*`  | One component per file: `button`, `dialog`, `select`, `sidebar`, `sonner` and so on |
| `./cn`            | The `cn()` class merge helper, the only one in the monorepo                         |
| `./composer/*`    | The box a message is written in: drafts, field, files, skeleton                     |
| `./files/*`       | Files a person chooses: uploads, what refuses one, the picker, the chip             |
| `./schema-form`   | `SchemaForm`, `SchemaFormLabels`, the RJSF widgets and templates                    |
| `./transcript/*`  | Reading and drawing a transcript: state, live stream, rows, components              |
| `./sse-reconnect` | Keeps a realtime stream open, with backoff                                          |
| `./keyset-paging` | The query key of a keyset-paged list                                                |
| `./local-storage` | Per-browser preferences                                                             |
| `./use-*`         | Small hooks: copy to clipboard, clocks, the mobile keyboard                         |

`package.json` is the full list.

The `./components/*` wildcard is not checked: importing a file that does not exist fails at bundle
time, not with Node's `ERR_PACKAGE_PATH_NOT_EXPORTED`. Look in `src/components/` when an import
fails.

## Theme

The host defines the Tailwind theme. The web app does it in `apps/web/src/styles.css`. A host needs the
light and dark tokens for the sidebar, background, foreground, popovers, borders, focus rings and
destructive actions.

The sidebar provider sets its own widths, the keyboard viewport helpers have fallbacks, and Base UI
computes popover, menu and select geometry at render time.

## License

Apache-2.0
