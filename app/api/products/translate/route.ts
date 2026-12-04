import { NextResponse } from "next/server"

import { authorizeAdminOrCron } from "@/lib/admin/authorize-admin-or-cron"
import { groqChatText } from "@/lib/ai/groq-client"
import { prisma } from "@/lib/prisma"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function looksNonEnglish(text: string) {
  return /[À-ÿ]|femme|homme|livraison|france|métropolitaine|metropolitaine|blazer lyocell|choisi|tendance/i.test(
    text
  )
}

async function translateCommercialText(input: string, kind: "title" | "description") {
  if (!input.trim() || !process.env.GROQ_API_KEY?.trim()) return input
  const prompt =
    kind === "title"
      ? `Translate to English commercial product title, max 60 chars, remove country names: "${input}"`
      : `Translate this product description to concise commercial English, keep facts and benefits, remove country/location mentions:\n\n${input}`
  try {
    const out = await groqChatText({
      temperature: 0.2,
      messages: [{ role: "user", content: prompt }],
    })
    return out || input
  } catch {
    return input
  }
}

/**
 * Bulk machine translation of catalog titles / descriptions — rewrites up to 200 PRODUCTS. Admin session or
 * CRON_SECRET only (security fix 2026-12-01: this route was open to anyone, so any visitor could rewrite catalog
 * texts through the LLM and spend the Groq quota).
 */
export async function POST(req: Request) {
  const gate = await authorizeAdminOrCron(req)
  if (!gate.ok) return NextResponse.json({ error: gate.error }, { status: gate.status })

  const products = await prisma.product.findMany({
    select: { id: true, name: true, description: true },
    take: 200,
  })

  let updated = 0
  for (const product of products) {
    if (!looksNonEnglish(`${product.name} ${product.description}`)) continue
    const translatedTitle = await translateCommercialText(product.name, "title")
    const translatedDescription = await translateCommercialText(
      product.description,
      "description"
    )
    await prisma.product.update({
      where: { id: product.id },
      data: {
        name: translatedTitle.slice(0, 120),
        description: translatedDescription,
      },
    })
    updated++
  }

  return NextResponse.json({ success: true, scanned: products.length, updated })
}
