import {
  evaluateOrderMoneyInvariants,
  type MoneyInvariantCode,
  type OrderMoneySnapshot,
} from "@/lib/finance/money-invariants"
import { HELD_TRANSFER_CODES } from "@/lib/finance/payout-preflight"
import { orderChargedTotalCents } from "@/lib/money/split-guard"
import { isOrderClosedForPayout } from "@/lib/orders/payment-state"

/**
 * Order money diagnosis — "why is this order's money where it is, and what should happen next?" in plain words.
 *
 * The invariants sentinel (`money-invariants.ts`) answers "is a rule broken?". This answers the questions an operator,
 * a support agent or a future autonomous agent actually asks about ONE order: where did each euro go, is anything
 * stuck, who must act (nobody / the engine on its own / a person), and how much money is at risk. Pure and
 * deterministic: the same snapshot always gives the same diagnosis, so it can be logged, diffed over time and tested.
 *
 * It adds two rules the sentinel does not have:
 *  - PLATFORM FLOOR: on any order, what left Affisell (payouts on a real rail to every beneficiary, Légion sponsor
 *    included, minus clawbacks) plus what went back to the buyer must not exceed what the buyer paid. Below that floor,
 *    Affisell funded the order from its own balance — whatever the cause (a bug, a late refund, a lost dispute);
 *  - LÉGION EXPOSURE: a sponsor override paid on an order that was later refunded / lost (not reclaimed today).
 * It detects and explains; it never repairs, never calls Stripe, never writes.
 */

export type DiagnosisActor = "none" | "engine" | "person"
export type DiagnosisVerdict = "healthy" | "watch" | "action_required" | "loss_detected"

export type DiagnosisFinding = {
  code: string
  verdict: Exclude<DiagnosisVerdict, "healthy">
  actor: DiagnosisActor
  /** Plain-language explanation (FR) — what is happening, with the numbers. */
  explanation: string
  /** What should happen next, and by whom. */
  nextStep: string
  /** Money that may be lost if nothing is done (cents, ≥ 0). */
  atRiskCents: number
}

export type OrderMoneyDiagnosisInput = OrderMoneySnapshot & {
  /** Extra attempt facts the sentinel does not need. Matched to `attempts` by role. */
  attemptDetails?: ReadonlyArray<{ role: string; errorCode: string | null; createdAt: Date; attempts: number }>
  now: Date
}

export type OrderMoneyDiagnosis = {
  orderId: string
  verdict: DiagnosisVerdict
  flows: {
    chargedCents: number
    refundedCents: number
    /** Net moved on a real rail per beneficiary role (PAYOUT − CLAWBACK), Légion sponsor included. */
    netOutByRole: Record<string, number>
    /** Charged − refunded − net out: what Affisell keeps (before Stripe fees). Negative = funded by Affisell. */
    platformKeptCents: number
  }
  findings: DiagnosisFinding[]
  atRiskCents: number
}

const REAL_RAILS = new Set(["connect", "lightning"])
const PAYOUT_TYPES = new Set(["PAYOUT", "LEGION_OVERRIDE"])
const STALE_PENDING_DAYS = 14
const STUCK_CLAWBACK_DAYS = 7
const DAY = 86_400_000
const eur = (c: number) => `${(c / 100).toFixed(2)} €`

// Keyed by string, not MoneyInvariantCode: a code added to the sentinel later (e.g. by #45) still gets a generic text.
const SENTINEL_TEXT: Record<string, { actor: DiagnosisActor; text: string; next: string }> = {
  refunds_exceed_charge: {
    actor: "person",
    text: "Le client a été remboursé de plus qu'il n'a payé.",
    next: "Vérifier les remboursements dans Stripe et l'enregistrement OrderStripeRefund.",
  },
  paid_more_than_payable: {
    actor: "person",
    text: "Un bénéficiaire a reçu plus que ce qui lui reste dû après remboursements.",
    next: "Reprise (reversal) du surplus après vérification ; ne jamais relancer le versement.",
  },
  several_transfers_one_role: {
    actor: "person",
    text: "Plusieurs virements pour le même rôle : double paiement probable.",
    next: "Identifier le virement en trop dans Stripe et le reprendre.",
  },
  paid_on_two_rails: {
    actor: "person",
    text: "Payé à la fois par Lightning et par Connect.",
    next: "Reprendre le paiement en double sur l'un des deux rails.",
  },
  paid_after_dispute_opened: {
    actor: "person",
    text: "Un versement est parti après l'ouverture d'un litige.",
    next: "Suivre le litige ; préparer la reprise s'il est perdu.",
  },
  success_without_ledger: {
    actor: "person",
    text: "Un virement réussi n'a pas de ligne au registre.",
    next: "Rapprocher avec Stripe et compléter le registre.",
  },
  ledger_transfer_without_success: {
    actor: "person",
    text: "Le registre montre un virement que les tentatives ne confirment pas.",
    next: "Rapprocher avec Stripe.",
  },
  paid_on_closed_order: {
    actor: "person",
    text: "De l'argent est parti sur une commande clôturée sans remboursement enregistré.",
    next: "Vérifier pourquoi la commande est clôturée et si une reprise est due.",
  },
  pending_attempt_on_closed_order: {
    actor: "engine",
    text: "Un versement en attente subsiste sur une commande clôturée.",
    next: "Le moteur doit l'annuler (supersede) ; sinon intervention.",
  },
  clawback_exceeds_paid: {
    actor: "person",
    text: "Le registre réclame plus que ce qui a été versé.",
    next: "Corriger la reprise surévaluée au registre.",
  },
}

function netOutByRole(snapshot: OrderMoneySnapshot): Record<string, number> {
  const out: Record<string, number> = {}
  for (const row of snapshot.ledger) {
    if (row.payoutRail === "phantom_legacy") continue
    const role = row.beneficiaryRole
    if (row.entryType === "CLAWBACK") out[role] = (out[role] ?? 0) - Math.max(0, row.amountCents)
    else if (PAYOUT_TYPES.has(row.entryType) && REAL_RAILS.has(row.payoutRail ?? "")) {
      out[role] = (out[role] ?? 0) + Math.max(0, row.amountCents)
    }
  }
  return out
}

const RANK: Record<DiagnosisVerdict, number> = { healthy: 0, watch: 1, action_required: 2, loss_detected: 3 }

export function diagnoseOrderMoney(input: OrderMoneyDiagnosisInput): OrderMoneyDiagnosis {
  const findings: DiagnosisFinding[] = []
  const charged = orderChargedTotalCents(input)
  const refunded = input.refunds.reduce((s, r) => s + Math.max(0, r.amountCents), 0)
  const byRole = netOutByRole(input)
  const netOut = Object.values(byRole).reduce((s, c) => s + c, 0)
  const kept = charged - refunded - netOut
  const closed = isOrderClosedForPayout(input)

  // 1. The sentinel's rules, explained.
  for (const v of evaluateOrderMoneyInvariants(input)) {
    const t = SENTINEL_TEXT[v.code as MoneyInvariantCode] ?? {
      actor: "person" as const,
      text: `Règle financière enfreinte (${v.code}) : ${v.detail}.`,
      next: "Examiner la commande avec le rapport money-invariants.",
    }
    const over = v.actualCents !== undefined && v.expectedCents !== undefined ? Math.max(0, v.actualCents - v.expectedCents) : 0
    findings.push({
      code: `invariant:${v.code}`,
      verdict: v.severity === "critical" || v.severity === "high" ? "action_required" : "watch",
      actor: t.actor,
      explanation: `${t.text}${v.role ? ` (rôle ${v.role})` : ""}${over > 0 ? ` Écart : ${eur(over)}.` : ""}`,
      nextStep: t.next,
      atRiskCents: over,
    })
  }

  // 2. Platform floor.
  if (charged > 0 && kept < -1) {
    findings.push({
      code: "platform_below_floor",
      verdict: "loss_detected",
      actor: "person",
      explanation:
        `Affisell a financé cette commande : payé ${eur(charged)}, remboursé ${eur(refunded)}, ` +
        `sorti vers les bénéficiaires ${eur(netOut)} — solde ${eur(kept)} (avant frais Stripe).`,
      nextStep: "Identifier le bénéficiaire payé en trop (détail par rôle) et décider d'une reprise.",
      atRiskCents: -kept,
    })
  }

  // 3. Légion sponsor override paid on an order that was later refunded / lost.
  const legionNet = byRole.LEGION_SPONSOR ?? 0
  if (legionNet > 0 && (refunded > 0 || closed)) {
    const share = charged > 0 ? Math.min(legionNet, Math.floor((legionNet * Math.min(refunded, charged)) / charged)) : 0
    const exposure = closed ? legionNet : share
    if (exposure > 0) {
      findings.push({
        code: "legion_override_not_reclaimed",
        verdict: "watch",
        actor: "person",
        explanation:
          `Bonus parrain Légion versé (${eur(legionNet)}) sur une commande ${closed ? "clôturée" : "partiellement remboursée"} ; ` +
          `il n'est pas repris aujourd'hui (exposition ${eur(exposure)}).`,
        nextStep: "Politique de reprise à décider (voir étude Légion) ; aucune action automatique.",
        atRiskCents: exposure,
      })
    }
  }

  // 4. Held and stale transfer legs.
  for (const a of input.attempts) {
    if (a.status !== "PENDING") continue
    const d = input.attemptDetails?.find((x) => x.role === a.role)
    const code = d?.errorCode ?? null
    if (code && (HELD_TRANSFER_CODES as readonly string[]).includes(code)) {
      findings.push({
        code: `held_leg:${code}`,
        verdict: "action_required",
        actor: "person",
        explanation: `Le versement ${a.role} (${eur(a.amountCents)}) est retenu : Stripe montre déjà de l'argent pour ce rôle (${code}).`,
        nextStep: "Reprendre le virement en trop ou enregistrer le versement comme payé ; ne jamais relancer le versement.",
        atRiskCents: a.amountCents,
      })
    } else if (!closed && d && input.now.getTime() - d.createdAt.getTime() > STALE_PENDING_DAYS * DAY) {
      const days = Math.floor((input.now.getTime() - d.createdAt.getTime()) / DAY)
      findings.push({
        code: "stale_pending_leg",
        verdict: "watch",
        actor: d.attempts > 0 ? "person" : "engine",
        explanation:
          `Le versement ${a.role} (${eur(a.amountCents)}) attend depuis ${days} jours` +
          (code ? ` (dernier code : ${code}).` : d.attempts > 0 ? ` après ${d.attempts} essais.` : " sans essai."),
        nextStep:
          d.attempts > 0
            ? "Lire le code d'erreur : compte Connect incomplet, retenue de libération ou litige."
            : "Vérifier que le job process-transfers tourne et que la commande est libérable.",
        atRiskCents: 0,
      })
    }
  }

  // 5. Refund recovery that does not finish.
  if ((input.paymentSettlementStatus ?? "").toUpperCase() === "REFUND_PENDING_CLAWBACK") {
    const lastRefund = input.ledger
      .filter((r) => r.entryType === "CLAWBACK")
      .reduce<Date | null>((m, r) => (m === null || r.createdAt > m ? r.createdAt : m), null)
    const stuck = lastRefund ? input.now.getTime() - lastRefund.getTime() > STUCK_CLAWBACK_DAYS * DAY : true
    findings.push({
      code: "refund_clawback_pending",
      verdict: stuck ? "action_required" : "watch",
      actor: stuck ? "person" : "engine",
      explanation: stuck
        ? `La reprise suite au remboursement n'aboutit pas depuis plus de ${STUCK_CLAWBACK_DAYS} jours.`
        : "La reprise suite au remboursement est en cours ; le moteur réessaie.",
      nextStep: stuck
        ? "Comparer le montant demandé et le montant réellement viré (cas corrigé par #45), puis reprendre à la main."
        : "Rien à faire tant que les essais continuent.",
      atRiskCents: Math.max(0, netOut - Math.max(0, charged - refunded)),
    })
  }

  // 6. Open dispute.
  if (input.disputes.some((d) => d.status === "dispute_open")) {
    findings.push({
      code: "dispute_open",
      verdict: "watch",
      actor: "person",
      explanation: `Un litige est ouvert sur le paiement (${eur(charged)} en jeu).`,
      nextStep: "Répondre au litige dans Stripe avant l'échéance ; les versements restent retenus.",
      atRiskCents: Math.max(0, charged - refunded),
    })
  }

  const verdict = findings.reduce<DiagnosisVerdict>((v, f) => (RANK[f.verdict] > RANK[v] ? f.verdict : v), "healthy")
  // Risk is not additive across findings that describe the same money: take the largest single exposure.
  const atRiskCents = findings.reduce((m, f) => Math.max(m, f.atRiskCents), 0)
  return {
    orderId: input.orderId,
    verdict,
    flows: { chargedCents: charged, refundedCents: refunded, netOutByRole: byRole, platformKeptCents: kept },
    findings: findings.sort((a, b) => RANK[b.verdict] - RANK[a.verdict] || b.atRiskCents - a.atRiskCents),
    atRiskCents,
  }
}

/** Portfolio view: the loss radar. Orders ranked by money at risk, with totals per finding code. */
export function summarizeDiagnoses(diagnoses: ReadonlyArray<OrderMoneyDiagnosis>): {
  orders: number
  byVerdict: Record<DiagnosisVerdict, number>
  atRiskCents: number
  byCode: Array<{ code: string; orders: number; atRiskCents: number }>
  top: Array<{ orderId: string; verdict: DiagnosisVerdict; atRiskCents: number; codes: string[] }>
} {
  const byVerdict: Record<DiagnosisVerdict, number> = { healthy: 0, watch: 0, action_required: 0, loss_detected: 0 }
  const codes = new Map<string, { orders: number; atRiskCents: number }>()
  for (const d of diagnoses) {
    byVerdict[d.verdict] += 1
    for (const f of d.findings) {
      const c = codes.get(f.code) ?? { orders: 0, atRiskCents: 0 }
      c.orders += 1
      c.atRiskCents += f.atRiskCents
      codes.set(f.code, c)
    }
  }
  return {
    orders: diagnoses.length,
    byVerdict,
    atRiskCents: diagnoses.reduce((s, d) => s + d.atRiskCents, 0),
    byCode: [...codes.entries()]
      .map(([code, v]) => ({ code, ...v }))
      .sort((a, b) => b.atRiskCents - a.atRiskCents || b.orders - a.orders),
    top: diagnoses
      .filter((d) => d.verdict !== "healthy")
      .slice()
      .sort((a, b) => RANK[b.verdict] - RANK[a.verdict] || b.atRiskCents - a.atRiskCents)
      .slice(0, 20)
      .map((d) => ({ orderId: d.orderId, verdict: d.verdict, atRiskCents: d.atRiskCents, codes: d.findings.map((f) => f.code) })),
  }
}
