"use client"

import Link from "next/link"
import { useTranslations } from "next-intl"
import { Clock, RotateCcw, ShieldCheck } from "lucide-react"

import type { BuyerOrderSituation } from "@/lib/commerce/buyer-order-situation"

/**
 * Explains a waiting order in plain words (`buyerOrderSituation`): what is happening, that the shopper has nothing to
 * do, what was charged. Shown above the tracking block; renders nothing for an order that is simply progressing.
 * Brand tokens only (brand-muted surface, AA text), no alarm colours for a normal wait.
 */
export function OrderSituationNotice({ situation }: { situation: BuyerOrderSituation }) {
  const t = useTranslations("buyerOrderDetail")
  if (situation.kind === "none") return null
  const content =
    situation.kind === "refund_in_progress"
      ? { Icon: RotateCcw, title: t("situationRefundTitle"), body: t("situationRefundBody") }
      : situation.kind === "supplier_check"
        ? { Icon: ShieldCheck, title: t("situationSupplierCheckTitle"), body: t("situationSupplierCheckBody") }
        : { Icon: Clock, title: t("situationPreparingLongTitle"), body: t("situationPreparingLongBody", { days: situation.days }) }
  return (
    <section
      role="status"
      data-testid="order-situation"
      data-kind={situation.kind}
      className="rounded-xl border border-[var(--brand-muted)] bg-[var(--brand-muted)]/60 p-4 text-sm text-zinc-800 dark:border-violet-900/50 dark:bg-violet-950/30 dark:text-zinc-100"
    >
      <p className="flex items-center gap-2 font-semibold text-[var(--brand)] dark:text-violet-200">
        <content.Icon className="size-4 shrink-0" aria-hidden />
        {content.title}
      </p>
      <p className="mt-1.5 leading-relaxed">{content.body}</p>
      {situation.kind !== "refund_in_progress" ? (
        <Link
          href="/support"
          className="mt-2 inline-flex text-sm font-medium text-[var(--brand)] underline-offset-2 hover:underline dark:text-violet-200"
        >
          {t("situationContactSupport")}
        </Link>
      ) : null}
    </section>
  )
}
