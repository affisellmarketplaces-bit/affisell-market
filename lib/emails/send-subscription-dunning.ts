import { readResendDeliveryConfig, sendResendEmail } from "@/lib/emails/resend-delivery"

/**
 * Subscription dunning notices (7-day grace period, lib/subscription-grace.ts):
 *  - "grace_started": the renewal payment failed; access is KEPT until {date}; pay the invoice (Stripe's hosted page,
 *    which also lets the customer change card) — Stripe keeps retrying on its own schedule meanwhile.
 *  - "suspended": the grace ended unpaid; paid features are suspended and come back automatically once paid.
 *  - "reactivated": the invoice was paid after a suspension; paid features are active again (no link, no date).
 *
 * Never throws (a mail failure must not fail the webhook: Stripe would redeliver and the plan logic is idempotent, but
 * the customer would get the notice twice). French by default, English otherwise. Only the recipient, the end date and
 * Stripe's hosted invoice URL go into the message — no amount computed here, no card detail.
 */
export type DunningNotice = "grace_started" | "suspended" | "reactivated"

type Copy = { subject: string; title: string; body: (date: string) => string; cta: string; footer: string }

const COPY: Record<"fr" | "en", Record<DunningNotice, Copy>> = {
  fr: {
    grace_started: {
      subject: "Paiement de votre abonnement Affisell refusé — accès maintenu 7 jours",
      title: "Votre paiement n'est pas passé",
      body: (d) =>
        `Le renouvellement de votre abonnement a échoué. Vos fonctionnalités payantes restent actives jusqu'au ${d}. Réglez la facture (ou changez de carte) avant cette date pour éviter leur suspension. Une nouvelle tentative de paiement sera aussi faite automatiquement.`,
      cta: "Régler ma facture",
      footer: "Si vous avez déjà réglé, ignorez ce message.",
    },
    suspended: {
      subject: "Fonctionnalités payantes Affisell suspendues — facture impayée",
      title: "Vos fonctionnalités payantes sont suspendues",
      body: (d) =>
        `Le délai de grâce s'est terminé le ${d} sans paiement. Votre compte et vos données restent intacts : vos fonctionnalités payantes reviennent automatiquement dès que la facture est réglée.`,
      cta: "Régler et réactiver",
      footer: "Une question ? Répondez simplement à cet e-mail.",
    },
    reactivated: {
      subject: "Paiement reçu — vos fonctionnalités Affisell sont réactivées",
      title: "Merci, votre abonnement est réactivé",
      body: () =>
        "Nous avons bien reçu votre paiement. Vos fonctionnalités payantes sont de nouveau actives, sans aucune action de votre part.",
      cta: "",
      footer: "Une question ? Répondez simplement à cet e-mail.",
    },
  },
  en: {
    grace_started: {
      subject: "Your Affisell subscription payment failed — access kept for 7 days",
      title: "Your payment did not go through",
      body: (d) =>
        `Your subscription renewal failed. Your paid features stay active until ${d}. Pay the invoice (or change card) before then to avoid a suspension. Another payment attempt will also be made automatically.`,
      cta: "Pay my invoice",
      footer: "If you have already paid, please ignore this message.",
    },
    suspended: {
      subject: "Affisell paid features suspended — unpaid invoice",
      title: "Your paid features are suspended",
      body: (d) =>
        `The grace period ended on ${d} without payment. Your account and data are untouched: your paid features come back automatically as soon as the invoice is paid.`,
      cta: "Pay and reactivate",
      footer: "Any question? Just reply to this email.",
    },
    reactivated: {
      subject: "Payment received — your Affisell features are active again",
      title: "Thank you, your subscription is active again",
      body: () => "We have received your payment. Your paid features are active again — nothing else to do on your side.",
      cta: "",
      footer: "Any question? Just reply to this email.",
    },
  },
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;")

/** Pure, exported for tests. Only an https Stripe-hosted URL is linked. */
export function renderDunningEmail(args: {
  notice: DunningNotice
  locale?: string | null
  graceEndsAtMs: number
  invoiceUrl: string | null
}): { subject: string; html: string } {
  const lang = args.locale?.toLowerCase().startsWith("fr") || !args.locale ? "fr" : "en"
  const c = COPY[lang][args.notice]
  const date = new Intl.DateTimeFormat(lang === "fr" ? "fr-FR" : "en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Europe/Paris",
  }).format(new Date(args.graceEndsAtMs))
  const url = args.invoiceUrl && /^https:\/\/([a-z0-9-]+\.)*stripe\.com\//i.test(args.invoiceUrl) ? args.invoiceUrl : null
  const button = url && c.cta
    ? `<p style="margin:24px 0"><a href="${esc(url)}" style="background:#7c3aed;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600">${esc(c.cta)}</a></p>`
    : ""
  const html = `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#18181b;max-width:560px;margin:0 auto;padding:24px"><h1 style="font-size:20px">${esc(c.title)}</h1><p style="line-height:1.6">${esc(c.body(date))}</p>${button}<p style="color:#71717a;font-size:13px">${esc(c.footer)}</p></body></html>`
  return { subject: c.subject, html }
}

export async function sendSubscriptionDunningEmail(args: {
  notice: DunningNotice
  to: string
  locale?: string | null
  graceEndsAtMs: number
  invoiceUrl: string | null
  /** Log correlation only. */
  subscriptionId: string
}): Promise<{ ok: boolean; error?: string }> {
  try {
    const config = readResendDeliveryConfig()
    if (!config) return { ok: false, error: "RESEND_API_KEY not configured" }
    const { subject, html } = renderDunningEmail(args)
    const sent = await sendResendEmail({ context: `subscription-${args.notice}`, config, intendedTo: args.to, subject, html })
    console.log("[subscription-dunning]", { notice: args.notice, subscriptionId: args.subscriptionId, ok: sent.ok })
    return sent.ok ? { ok: true } : { ok: false, error: sent.error }
  } catch (e) {
    console.error("[subscription-dunning]", {
      notice: args.notice,
      subscriptionId: args.subscriptionId,
      error: e instanceof Error ? e.name : "unknown",
    })
    return { ok: false, error: "send_failed" }
  }
}
