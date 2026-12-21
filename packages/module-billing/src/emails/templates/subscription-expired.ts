// SPDX-License-Identifier: Apache-2.0

import type { SubscriptionExpiredProps, RenderedEmail, BillingEmailContext } from "../types.ts";
import { wrapBillingLayout, ctaButton } from "../layout.ts";

const strings = {
  fr: {
    subject: "Votre abonnement Appstrate a expiré",
    heading: "Abonnement expiré",
    body: "Votre abonnement est terminé. Votre compte a été basculé sur le plan Free avec 0 crédit disponible.",
    details: "Pour continuer à exécuter vos agents, réabonnez-vous à un plan payant.",
    button: "Se réabonner",
    footer:
      "Vos agents et configurations sont conservés \u2014 ils seront disponibles dès que vous vous réabonnerez.",
  },
  en: {
    subject: "Your Appstrate subscription has expired",
    heading: "Subscription expired",
    body: "Your subscription has ended. Your account has been switched to the Free plan with 0 available credits.",
    details: "To continue running your agents, resubscribe to a paid plan.",
    button: "Resubscribe",
    footer:
      "Your agents and configurations are preserved \u2014 they will be available as soon as you resubscribe.",
  },
} as const;

export function renderSubscriptionExpiredEmail(
  props: SubscriptionExpiredProps,
  context?: BillingEmailContext,
): RenderedEmail {
  const { resubscribeUrl, locale } = props;
  const s = strings[locale] ?? strings.fr;

  const content = `
<h1 style="margin:0 0 16px;font-size:22px;font-weight:600;color:#1a1a1a;">${s.heading}</h1>
<p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:#525252;">${s.body}</p>
<p style="margin:0 0 8px;font-size:15px;line-height:1.6;color:#525252;">${s.details}</p>
${ctaButton(s.button, resubscribeUrl)}`;

  return {
    subject: s.subject,
    html: wrapBillingLayout({ locale, content, footer: s.footer, orgName: context?.orgName }),
  };
}
