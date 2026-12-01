"use client"

import { useCallback, useEffect, useId, useRef, useState, type ComponentProps } from "react"

import { FastLink } from "@/components/navigation/fast-link"
import {
  allowsDwellPrefetch,
  INTENT_DWELL_BUDGET,
  INTENT_DWELL_MS,
  intentPrefetchProp,
  pickDwellTarget,
  type ConnectionHints,
} from "@/lib/intent-prefetch"

/**
 * One dwell tracker per page (module singleton): cards register their element; after a real scroll stops for
 * `INTENT_DWELL_MS`, the card in the middle of the screen gets its full prefetch. Nothing runs before the first
 * scroll — at load the shopper has not chosen anything yet. Rules: `lib/intent-prefetch.ts`.
 */
type Entry = { el: HTMLElement; upgrade: () => void }
const entries = new Map<string, Entry>()
let timer: ReturnType<typeof setTimeout> | null = null
let listening = false
let used = 0

function connection(): ConnectionHints | null {
  if (typeof navigator === "undefined") return null
  const c = (navigator as Navigator & { connection?: ConnectionHints }).connection
  return c ? { saveData: c.saveData, effectiveType: c.effectiveType } : null
}

function settle() {
  timer = null
  if (used >= INTENT_DWELL_BUDGET || !allowsDwellPrefetch(connection())) return
  const cards = [...entries.entries()].map(([key, { el }]) => {
    const r = el.getBoundingClientRect()
    return { key, top: r.top, bottom: r.bottom }
  })
  const key = pickDwellTarget(cards, window.innerHeight)
  if (!key) return
  const entry = entries.get(key)
  if (!entry) return
  entries.delete(key) // one upgrade per card
  used += 1
  entry.upgrade()
}

function onScroll() {
  if (timer) clearTimeout(timer)
  timer = setTimeout(settle, INTENT_DWELL_MS)
}

function register(key: string, entry: Entry) {
  entries.set(key, entry)
  if (!listening && typeof window !== "undefined") {
    listening = true
    window.addEventListener("scroll", onScroll, { passive: true })
  }
  return () => {
    entries.delete(key)
    if (entries.size === 0 && listening) {
      listening = false
      window.removeEventListener("scroll", onScroll)
      if (timer) clearTimeout(timer)
      timer = null
    }
  }
}

/** Test seam: forget the per-page budget (a client navigation keeps the module alive). */
export function resetIntentPrefetchBudget() {
  used = 0
}

/**
 * `prefetch` prop + intent handlers for a product link. Spread `handlers` on the link and attach `ref` to it.
 * Disabled → plain `false` (no prefetch at all, e.g. supplier/affiliate previews).
 */
export function useIntentPrefetch(enabled = true) {
  const [intent, setIntent] = useState(false)
  const key = useId()
  const ref = useRef<HTMLAnchorElement | null>(null)
  const mark = useCallback(() => setIntent(true), [])

  useEffect(() => {
    if (!enabled || intent) return
    const el = ref.current
    if (!el) return
    return register(key, { el, upgrade: mark })
  }, [enabled, intent, key, mark])

  return {
    ref,
    prefetch: enabled ? intentPrefetchProp(intent) : (false as const),
    handlers: enabled
      ? { onMouseEnter: mark, onFocus: mark, onTouchStart: mark, onPointerDown: mark }
      : ({} as Record<string, never>),
  }
}

type FastLinkProps = ComponentProps<typeof FastLink>

/** `FastLink` whose full-page prefetch waits for the shopper's intent (glass home shell, other product rails). */
export function IntentFastLink(props: Omit<FastLinkProps, "prefetch" | "ref">) {
  const { ref, prefetch, handlers } = useIntentPrefetch(true)
  const p = props as Record<string, unknown> & {
    onMouseEnter?: (e: unknown) => void
    onFocus?: (e: unknown) => void
    onTouchStart?: (e: unknown) => void
    onPointerDown?: (e: unknown) => void
  }
  return (
    <FastLink
      {...(props as FastLinkProps)}
      ref={ref}
      prefetch={prefetch}
      onMouseEnter={(e) => {
        handlers.onMouseEnter?.()
        p.onMouseEnter?.(e)
      }}
      onFocus={(e) => {
        handlers.onFocus?.()
        p.onFocus?.(e)
      }}
      onTouchStart={(e) => {
        handlers.onTouchStart?.()
        p.onTouchStart?.(e)
      }}
      onPointerDown={(e) => {
        handlers.onPointerDown?.()
        p.onPointerDown?.(e)
      }}
    />
  )
}
