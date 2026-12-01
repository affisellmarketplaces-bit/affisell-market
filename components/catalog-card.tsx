"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import type { ReactNode } from "react"

import { useIntentPrefetch } from "@/components/navigation/intent-prefetch"

type Props = {
  href: string
  children: ReactNode
  className?: string
  prefetch?: boolean
}

/**
 * Catalog link with intent-based route warmup (hover / touch). `prefetch` (default on) now means: the page frame while
 * the card is visible, the FULL product page only once the shopper shows intent (`lib/intent-prefetch.ts`).
 */
export function CatalogCard({ href, children, className, prefetch = true }: Props) {
  const router = useRouter()
  const intent = useIntentPrefetch(prefetch)

  const warmRoute = () => {
    try {
      router.prefetch(href)
    } catch {
      /* ignore */
    }
  }

  return (
    <Link
      href={href}
      ref={intent.ref}
      prefetch={intent.prefetch}
      className={className}
      onMouseEnter={() => {
        intent.handlers.onMouseEnter?.()
        warmRoute()
      }}
      onTouchStart={(e) => {
        intent.handlers.onTouchStart?.(e)
        warmRoute()
      }}
      onMouseLeave={intent.handlers.onMouseLeave}
      onTouchMove={intent.handlers.onTouchMove}
      onTouchEnd={intent.handlers.onTouchEnd}
      onFocus={intent.handlers.onFocus}
      onPointerDown={intent.handlers.onPointerDown}
    >
      {children}
    </Link>
  )
}
