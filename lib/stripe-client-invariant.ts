/**
 * Static invariant behind the Stripe Test / Live barrier (lib/stripe-mode.ts). Pure: it receives a file's path and
 * text; `lib/__tests__/stripe-test-live-separation.test.ts` runs it over every tracked source file and also feeds it
 * planted violations to prove each rule fires.
 *
 * Rules
 *  - client: a Stripe client may only be constructed in `lib/stripe.ts` (application code: app/, lib/, workers/). It
 *    catches `new Stripe(`, any alias of the default import (`import S from "stripe"; new S(`), `import * as S`,
 *    a require of the package (direct call or through a variable), a call without `new`, and any dynamic import of it.
 *    Using the package for its types or `Stripe.errors` stays allowed.
 *  - script_guard: a script (scripts/) may construct its own client only after `assertScriptStripeKey(`.
 *  - webhook_mode: a route that verifies Stripe signatures (`constructEvent(`) must also check the event's mode
 *    (`eventModeMatchesKey(`) and handle `StripeModeMismatchError`.
 *  - processor_caller: only the two webhook routes (and the idempotence test script) may call the processor.
 */

export type StripeInvariantRule = "client" | "script_guard" | "webhook_mode" | "processor_caller"

export type StripeInvariantViolation = { file: string; rule: StripeInvariantRule; detail: string }

export const STRIPE_CLIENT_FACTORY = "lib/stripe.ts"

export const WEBHOOK_PROCESSOR_CALLERS = new Set([
  "app/api/webhooks/stripe/route.ts",
  "app/api/stripe/webhook/route.ts",
  "scripts/test-webhook-idempotence.ts",
])

const SOURCE_RE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/

/** This file describes the forbidden patterns (in comments and regexes): it is the only source excluded from its own scan. */
export const STRIPE_INVARIANT_SELF = "lib/stripe-client-invariant.ts"

export function isScannedFile(file: string): boolean {
  if (!SOURCE_RE.test(file) || file === STRIPE_INVARIANT_SELF) return false
  if (file.includes("node_modules/") || file.includes("/__tests__/") || /\.test\.[a-z]+$/.test(file)) return false
  return /^(app|lib|workers|scripts)\//.test(file)
}

/** Removes comments and string-free noise enough for a conservative scan (keeps string literals: module names). */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1")
}

const MOD = `["'\`]stripe["'\`]`

/** Index of the first construction of a Stripe client in `code`, or -1. */
export function firstStripeConstruction(code: string): { index: number; what: string } | null {
  const hits: { index: number; what: string }[] = []
  const push = (re: RegExp, what: string) => {
    const m = re.exec(code)
    if (m) hits.push({ index: m.index, what })
  }

  // Local names bound to the package (default import, namespace import, require).
  const names = new Set<string>()
  for (const m of code.matchAll(new RegExp(`import\\s+(?!type\\b)([A-Za-z_$][\\w$]*)\\s*(?:,[^;]*)?from\\s*${MOD}`, "g"))) names.add(m[1])
  for (const m of code.matchAll(new RegExp(`import\\s+\\*\\s+as\\s+([A-Za-z_$][\\w$]*)\\s+from\\s*${MOD}`, "g"))) names.add(m[1])
  for (const m of code.matchAll(new RegExp(`(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*require\\(\\s*${MOD}\\s*\\)`, "g"))) names.add(m[1])
  for (const m of code.matchAll(new RegExp(`([A-Za-z_$][\\w$]*)\\s*=\\s*require\\(\\s*${MOD}\\s*\\)`, "g"))) names.add(m[1])

  for (const n of names) {
    const id = n.replace(/\$/g, "\\$")
    push(new RegExp(`\\bnew\\s+${id}(?:\\.default)?\\s*\\(`), `new ${n}(`)
    push(new RegExp(`(?<![\\w$.])${id}(?:\\.default)?\\s*\\(`), `${n}(`)
    // An alias of the alias: const S2 = Stripe / Stripe.default
    push(new RegExp(`=\\s*${id}(?:\\.default)?\\s*[;\\n]`), `alias of ${n}`)
  }
  push(new RegExp(`require\\(\\s*${MOD}\\s*\\)(?:\\.default)?\\s*\\(`), "require(stripe)(")
  push(new RegExp(`import\\(\\s*${MOD}\\s*\\)`), "dynamic import(stripe)")
  if (hits.length === 0) return null
  return hits.sort((a, b) => a.index - b.index)[0]
}

export function scanStripeUsage(file: string, source: string): StripeInvariantViolation[] {
  if (!isScannedFile(file)) return []
  const code = stripComments(source)
  const out: StripeInvariantViolation[] = []

  const construction = firstStripeConstruction(code)
  if (construction && file !== STRIPE_CLIENT_FACTORY) {
    if (file.startsWith("scripts/")) {
      const guard = code.indexOf("assertScriptStripeKey(")
      if (guard < 0 || guard > construction.index) {
        out.push({ file, rule: "script_guard", detail: `${construction.what} without a prior assertScriptStripeKey(` })
      }
    } else {
      out.push({ file, rule: "client", detail: `${construction.what} outside ${STRIPE_CLIENT_FACTORY} (use getStripeClient())` })
    }
  }

  if (file.startsWith("app/") && /\.constructEvent\s*\(/.test(code)) {
    if (!/\beventModeMatchesKey\s*\(/.test(code) || !/\bStripeModeMismatchError\b/.test(code)) {
      out.push({ file, rule: "webhook_mode", detail: "constructEvent( without eventModeMatchesKey( and StripeModeMismatchError" })
    }
  }

  if (/\bprocessStripeWebhookEvent\s*\(/.test(code) && file !== "lib/stripe-webhook-processor.ts" && !WEBHOOK_PROCESSOR_CALLERS.has(file)) {
    out.push({ file, rule: "processor_caller", detail: "processStripeWebhookEvent( called outside the webhook routes" })
  }
  return out
}
