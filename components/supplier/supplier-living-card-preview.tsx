"use client"

import { useEffect, useMemo, useState } from "react"
import { AlertTriangle, CheckCircle2, CircleAlert } from "lucide-react"
import { useTranslations } from "next-intl"

import { ProductCard } from "@/components/product/ProductCard"
import {
  buildSupplierCardPreview,
  type CardPreviewCheck,
  type SupplierCardPreviewInput,
} from "@/lib/supplier-card-preview"
import { cn } from "@/lib/utils"

/**
 * Supplier card preview — the REAL buyer `ProductCard` (living preview included: hover it), fed by the form being
 * edited, plus what the catalog will do with each element (`lib/supplier-card-preview.ts`).
 *
 * Read-only: it never writes, saves or changes the form. Clicks on the card are swallowed (no navigation).
 * - `inline`: inside a form column (classic form, add and edit);
 * - `sidebar`: desktop column of the Express wizard (hidden below lg);
 * - `drawer`: mobile bottom sheet of the Express wizard — collapsed to a one-line summary by default so it never
 *   covers the form (the previous preview occupied the bottom of the screen permanently).
 */
export function SupplierLivingCardPreview({
  input,
  variant = "inline",
  className,
}: {
  input: SupplierCardPreviewInput
  variant?: "inline" | "sidebar" | "drawer"
  className?: string
}) {
  const t = useTranslations("supplier.cardPreview")
  const debounced = useDebounced(input, 300)
  const preview = useMemo(() => buildSupplierCardPreview(debounced), [debounced])
  const toImprove = preview.checks.filter((c) => c.severity !== "ok").length

  const status = (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold",
        !preview.ready
          ? "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300"
          : toImprove > 0
            ? "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
            : "bg-affiliate-muted text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200"
      )}
      data-testid="card-preview-status"
    >
      {!preview.ready ? t("statusIncomplete") : toImprove > 0 ? t("improveCount", { count: toImprove }) : t("statusReady")}
    </span>
  )

  const body = (
    <div className="space-y-3">
      <div
        className="mx-auto w-full max-w-[240px]"
        onClickCapture={(e) => {
          // Preview only: the card link must not navigate away from the form.
          e.preventDefault()
        }}
      >
        <ProductCard
          product={{
            // No listing id: an unsaved product has no image proxy; a missing photo shows the standard placeholder.
            title: preview.card.title || t("titlePlaceholder"),
            image: preview.card.image,
            price: preview.card.price,
            compareAt: preview.card.compareAt,
            previewVideo: preview.card.previewVideo,
            previewPhotos: preview.card.previewPhotos,
          }}
          mode="customer"
          href="#card-preview"
        />
      </div>
      <ul className="space-y-1.5" data-testid="card-preview-checks">
        {preview.checks.map((c, i) => (
          <CheckRow key={`${c.code}-${i}`} check={c} />
        ))}
      </ul>
      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{t("note")}</p>
    </div>
  )

  const heading = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{t("title")}</p>
      {status}
    </div>
  )

  if (variant === "drawer") {
    return (
      <details
        className={cn(
          "fixed inset-x-0 bottom-0 z-40 max-h-[80vh] overflow-y-auto border-t border-zinc-200 bg-white/95 px-4 py-3 backdrop-blur-md dark:border-zinc-800 dark:bg-zinc-950/95 lg:hidden",
          className
        )}
        aria-label={t("title")}
      >
        <summary className="cursor-pointer list-none">{heading}</summary>
        <div className="pt-3">
          <p className="mb-3 text-xs text-zinc-600 dark:text-zinc-400">{t("subtitle")}</p>
          {body}
        </div>
      </details>
    )
  }

  return (
    <section
      className={cn(
        "rounded-2xl border border-[color:var(--affisell-premium-border)] bg-white p-4 shadow-[var(--affisell-premium-shadow-soft)] dark:bg-zinc-950",
        variant === "sidebar" && "hidden lg:block",
        className
      )}
      aria-label={t("title")}
      data-testid="supplier-card-preview"
    >
      {heading}
      <p className="mb-3 mt-1 text-xs text-zinc-600 dark:text-zinc-400">{t("subtitle")}</p>
      {body}
    </section>
  )
}

function CheckRow({ check }: { check: CardPreviewCheck }) {
  const t = useTranslations("supplier.cardPreview.checks")
  const Icon = check.severity === "ok" ? CheckCircle2 : check.severity === "blocker" ? CircleAlert : AlertTriangle
  const { code, severity, ...params } = check
  return (
    <li className="flex gap-2 text-xs leading-snug text-zinc-700 dark:text-zinc-300" data-check={code} data-severity={severity}>
      <Icon
        aria-hidden
        className={cn(
          "mt-0.5 size-3.5 shrink-0",
          severity === "ok" ? "text-affiliate" : severity === "blocker" ? "text-destructive" : "text-amber-600"
        )}
      />
      <span>{t(code, params as Record<string, string | number>)}</span>
    </li>
  )
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return debounced
}
