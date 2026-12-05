"use client"

import { AlertCircle, X } from "lucide-react"

/**
 * Inline notice for a one-tap buy that did not reach the payment page. NOT a Sonner toast on purpose: the global
 * toaster is unmounted on immersive routes (`isImmersiveBuyerRoute`: product pages, Discover, Pulse, Luxe…), which are
 * exactly where one-tap buy lives — a toast there is silently dropped. Rendered by `useBuyNowWithIdentity` inside the
 * `identitySheet` fragment every caller already mounts. Brand tokens, `role="alert"` (announced once), dismissible,
 * above the mobile buy bar and the safe area; no motion beyond an opacity fade (none with reduced motion).
 */
export function BuyNowNotice({
  message,
  dismissLabel,
  onDismiss,
}: {
  message: string | null
  dismissLabel: string
  onDismiss: () => void
}) {
  if (!message) return null
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+5.5rem)] z-[300] flex justify-center px-3 lg:bottom-6">
      <div
        role="alert"
        data-testid="buy-now-notice"
        className="pointer-events-auto flex max-w-md items-start gap-2.5 rounded-xl border border-[var(--brand-muted)] bg-white/95 px-3.5 py-3 text-sm text-zinc-900 shadow-lg backdrop-blur motion-safe:animate-in motion-safe:fade-in dark:border-violet-900/60 dark:bg-zinc-900/95 dark:text-zinc-100"
      >
        <AlertCircle className="mt-0.5 size-4 shrink-0 text-[var(--brand)] dark:text-violet-300" aria-hidden />
        <p className="leading-snug">{message}</p>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          className="-m-1 ml-1 shrink-0 rounded-md p-1 text-zinc-500 hover:text-zinc-900 focus-visible:outline-2 focus-visible:outline-[var(--brand)] dark:text-zinc-400 dark:hover:text-zinc-100"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
    </div>
  )
}
