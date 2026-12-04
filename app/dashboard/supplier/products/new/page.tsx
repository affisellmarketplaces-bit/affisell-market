import { redirect } from "next/navigation"
import { requireSupplierSession } from "@/lib/dashboard-session"
import { Suspense } from "react"
import { getTranslations } from "next-intl/server"

import { BentoShell } from "@/components/affisell/bento-ui"
import { SupplierProductsNewShell } from "@/components/supplier/supplier-products-new-shell"
import {
  isWizardV2EnvEnabled,
  resolveProductWizardVersion,
  resolveWizardV2Mode,
} from "@/lib/product-wizard-v2/feature-flag"
import { normalizeWizardV2SearchParams } from "@/lib/product-wizard-v2/wizard-v2-routes"

function searchParamsToUrlSearchParams(
  sp: Record<string, string | string[] | undefined>
): URLSearchParams {
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(sp)) {
    if (typeof value === "string") qs.set(key, value)
    else if (Array.isArray(value)) value.forEach((v) => qs.append(key, v))
  }
  return qs
}

function SupplierNewProductFallback({ label }: { label: string }) {
  return (
    <BentoShell>
      <div className="mx-auto max-w-6xl px-4 py-8 md:px-8 md:py-10">
        <div
          className="relative overflow-hidden rounded-3xl border border-violet-200/50 bg-white/80 p-8 shadow-sm shadow-violet-500/5 ring-1 ring-black/[0.03] backdrop-blur-md dark:border-violet-900/35 dark:bg-zinc-950/70 dark:ring-white/10 sm:p-10"
          aria-busy
          aria-label={label}
        >
          <div
            className="pointer-events-none absolute inset-0 opacity-40 dark:opacity-[0.18]"
            style={{
              backgroundImage: `
                radial-gradient(ellipse 80% 55% at 15% -10%, rgba(139,92,246,0.22), transparent 50%),
                radial-gradient(ellipse 60% 45% at 92% 8%, rgba(20,184,166,0.14), transparent 45%)
              `,
            }}
            aria-hidden
          />
          <div className="relative flex flex-col items-center justify-center gap-4 py-12 sm:py-16">
            <div className="h-10 w-10 animate-pulse rounded-2xl bg-violet-200/70 dark:bg-violet-900/50" />
            <div className="h-4 w-40 max-w-full animate-pulse rounded-full bg-zinc-200/90 dark:bg-zinc-700/80" />
            <div className="h-3 w-56 max-w-full animate-pulse rounded-full bg-zinc-100 dark:bg-zinc-800/80" />
            <p className="text-sm font-medium text-zinc-500 dark:text-zinc-300">{label}</p>
          </div>
        </div>
      </div>
    </BentoShell>
  )
}

export default async function SupplierNewProductPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const session = await requireSupplierSession("/dashboard/supplier/products/new")
  const tForm = await getTranslations("supplier.form")
  const sp = await searchParams
  const qs = searchParamsToUrlSearchParams(sp)
  const wizardVersion = resolveProductWizardVersion({
    wizardQuery: typeof sp.wizard === "string" ? sp.wizard : null,
    modeQuery: typeof sp.mode === "string" ? sp.mode : null,
    envEnabled: isWizardV2EnvEnabled(),
  })

  const editId = typeof sp.edit === "string" ? sp.edit.trim() : ""
  if (wizardVersion === "v2" && !editId) {
    const normalized = normalizeWizardV2SearchParams(qs, { defaultMode: "pro" })
    const next = normalized.toString()
    if (next !== qs.toString()) {
      redirect(`/dashboard/supplier/products/new?${next}`)
    }
  }

  const initialMode = resolveWizardV2Mode(typeof sp.mode === "string" ? sp.mode : null)

  return (
    <Suspense fallback={<SupplierNewProductFallback label={tForm("loadingWorkspace")} />}>
      <SupplierProductsNewShell
        ownerUserId={session.user.id}
        wizardVersion={wizardVersion}
        initialMode={initialMode}
      />
    </Suspense>
  )
}
