// SPDX-License-Identifier: Apache-2.0

import { escapeHtml } from "@appstrate/core/html";
import { linkValiditySentence, type EmailPropsMap, type RenderedEmail } from "@appstrate/emails";
import { wrapBillingLayout, ctaButton } from "../layout.ts";

const strings = {
  fr: {
    subject: "Réinitialisez votre mot de passe",
    heading: "Mot de passe oublié ?",
    body: "Cliquez sur le bouton ci-dessous pour réinitialiser votre mot de passe.",
    button: "Réinitialiser le mot de passe",
    fallback: "Ou copiez ce lien dans votre navigateur :",
    footer: "Si vous n'avez pas demandé cette réinitialisation, vous pouvez ignorer cet email.",
  },
  en: {
    subject: "Reset your password",
    heading: "Forgot your password?",
    body: "Click the button below to reset your password.",
    button: "Reset password",
    fallback: "Or copy this link into your browser:",
    footer: "If you didn't request this reset, you can safely ignore this email.",
  },
} as const;

export function renderBillingResetPasswordEmail(
  props: EmailPropsMap["reset-password"],
): RenderedEmail {
  const { url, locale, expiresInMinutes } = props;
  const s = strings[locale] ?? strings.fr;

  const content = `
<h1 style="margin:0 0 16px;font-size:22px;font-weight:600;color:#1a1a1a;">${s.heading}</h1>
<p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:#525252;">${s.body}</p>
${ctaButton(s.button, url)}
<p style="margin:0 0 4px;font-size:13px;color:#737373;">${s.fallback}</p>
<p style="margin:0;font-size:13px;word-break:break-all;"><a href="${url}" style="color:#6d28d9;">${escapeHtml(url)}</a></p>`;

  return {
    subject: s.subject,
    html: wrapBillingLayout({
      locale,
      content,
      footer: `${linkValiditySentence(expiresInMinutes, locale)} ${s.footer}`,
    }),
  };
}
