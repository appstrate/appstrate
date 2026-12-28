# @appstrate/emails

The templates of the emails the platform sends, in two languages, with a way for a module to replace
them.

## Usage

```typescript
import { renderEmail } from "@appstrate/emails";

const { subject, html } = renderEmail("verification", {
  user: { name: "Ada", email: "ada@example.com" },
  url: "https://app.example.com/verify?token=abc",
  expiresInMinutes: 60,
  locale: "fr",
});
```

Each type has its own properties (`EmailPropsMap` in `src/types.ts`).

## Email types

| Type                        | Sent when                                            |
| --------------------------- | ---------------------------------------------------- |
| `verification`              | A new account must verify its address                |
| `existing-account`          | Someone signs up with an address that has an account |
| `invitation`                | Someone is invited to an organization                |
| `magic-link`                | Someone signs in by link                             |
| `reset-password`            | Someone asks to reset a password                     |
| `password-changed`          | A password was changed                               |
| `email-change-confirmation` | An account asks to change its address (old address)  |

## Locales

French (`fr`) and English (`en`). Auth emails use the account's language, and French when there is none.

## Module overrides

A module replaces templates, for example with branded ones, by declaring `emailOverrides`. The
platform registers them at boot, and every type the module does not declare keeps the default. The
billing module (`@appstrate/module-billing`) does this.
