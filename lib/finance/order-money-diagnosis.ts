import {
  evaluateOrderMoneyInvariants,
  type MoneyInvariantCode,
  type OrderMoneySnapshot,
} from "@/lib/finance/money-invariants"
import { HELD_TRANSFER_CODES } from "@/lib/finance/payout-preflight"
import { orderChargedTotalCents } from "@/lib/money/split-guard"
import { isOrderClosedForPayout } from "@/lib/orders/payment-state"

/**
 * Order money diagnosis — "why is this order's money where it is, what is it worth, and what should happen next?"
 *
 * The invariants sentinel (`money-invariants.ts`) answers "is a rule broken?". This answers what an operator, a
 * support agent or a future autonomous agent asks about ONE order, and it says how sure it is:
 *
 *   nature            confirmed_loss      the recorded data alone shows Affisell paid out money that nothing will bring back
 *                     potential_exposure  money that may be lost (recovery still running, open dispute, policy gap)
 *                     accounting_anomaly  the records disagree with each other; money may or may not have moved
 *                     no_loss_anomaly     something is off but no money is at stake (a stale leg, a cosmetic state)
 *   amounts           atRiskCents = recoverableCents (a reversal path exists: the money sits with one of our
 *                     beneficiaries) + unrecoverableCents (nothing in the system can take it back today)
 *   evidence          the facts the conclusion rests on — a person can check them without re-deriving anything
 *   reasoning         why these facts lead to this conclusion, and what is NOT known (Stripe fees, balances)
 *   actor / nextStep  who must act (none / engine / person) and what to do
 *   priority          0–100 from nature, urgency and amount (`priorityOf`), to sort a queue of work
 *
 * Pure and deterministic: the same snapshot always gives the same diagnosis, so it can be logged, diffed over time and
 * tested. It detects and explains; it never repairs, never calls Stripe, never writes.
 */

export type DiagnosisActor = "none" | "engine" | "person"
export type DiagnosisVerdict = "healthy" | "watch" | "action_required" | "loss_detected"
export type DiagnosisNature = "confirmed_loss" | "potential_exposure" | "accounting_anomaly" | "no_loss_anomaly"
export type DiagnosisUrgency = "now" | "days" | "weeks"

export type DiagnosisFinding = {
  code: string
  nature: DiagnosisNature
  verdict: Exclude<DiagnosisVerdict, "healthy">
  actor: DiagnosisActor
  urgency: DiagnosisUrgency
  /** Plain-language explanation (FR) — what is happening, with the numbers. */
  explanation: string
  /** Why the facts lead to this conclusion, and what is not known. */
  reasoning: string
  evidence: string[]
  /** What should happen next, and by whom. */
  nextStep: string
  /** Money that may be lost if nothing is done (cents, ≥ 0) = recoverable + unrecoverable. */
  atRiskCents: number
  recoverableCents: number
  unrecoverableCents: number
  /** 0–100. */
  priority: number
}

export type OrderMoneyDiagnosisInput = OrderMoneySnapshot & {
  /** Extra attempt facts the sentinel does not need. Matched to `attempts` by role. */
  attemptDetails?: ReadonlyArray<{ role: string; errorCode: string | null; createdAt: Date; attempts: number }>
  /** Fulfilment facts (optional): when the parcel left, and what auto-buy paid a supplier for it. */
  shipment?: { shippedAt: Date | null; trackingNumber: string | null; autoBuyCostCents?: number | null }
  now: Date
}

export type OrderMoneyDiagnosis = {
  orderId: string
  verdict: DiagnosisVerdict
  /** The single most urgent thing about this order and what to do (null when healthy). */
  headline: string | null
  flows: {
    chargedCents: number
    refundedCents: number
    /** Net moved on a real rail per beneficiary role (PAYOUT − CLAWBACK), Légion sponsor included. */
    netOutByRole: Record<string, number>
    /** Charged − refunded − net out: what Affisell keeps (VAT and Stripe fees included). Negative = funded by Affisell. */
    platformKeptCents: number
    /** VAT still owed on what was not refunded (proportional estimate). */
    vatOwedCents: number
  }
  findings: DiagnosisFinding[]
  /** Largest single exposure (findings about the same money are not added). */
  atRiskCents: number
  priority: number
}

const REAL_RAILS = new Set(["connect", "lightning"])
const PAYOUT_TYPES = new Set(["PAYOUT", "LEGION_OVERRIDE"])
const STALE_PENDING_DAYS = 14
const STUCK_CLAWBACK_DAYS = 7
const DAY = 86_400_000
const TOLERANCE_CENTS = 1
const eur = (c: number) => `${(c / 100).toFixed(2)} €`

const NATURE_WEIGHT: Record<DiagnosisNature, number> = {
  confirmed_loss: 1,
  potential_exposure: 0.7,
  accounting_anomaly: 0.6,
  no_loss_anomaly: 0.2,
}
const URGENCY_WEIGHT: Record<DiagnosisUrgency, number> = { now: 1, days: 0.75, weeks: 0.5 }

/**
 * Priority 0–100 = 100 × nature × urgency × amount factor. The amount factor grows with the log of the euros at risk
 * (≤ 1 € → 0.4, 10 € → 0.6, 100 € → 0.8, ≥ 1 000 € → 1): a 2 € Légion bonus never outranks a 900 € loss, and a small
 * confirmed loss still outranks a large cosmetic anomaly.
 */
export function priorityOf(f: Pick<DiagnosisFinding, "nature" | "urgency" | "atRiskCents">): number {
  const euros = Math.max(0, f.atRiskCents) / 100
  const amount = Math.min(1, 0.4 + 0.2 * Math.log10(Math.max(1, euros)))
  return Math.round(100 * NATURE_WEIGHT[f.nature] * URGENCY_WEIGHT[f.urgency] * amount)
}

const VERDICT_OF: Record<DiagnosisNature, Exclude<DiagnosisVerdict, "healthy">> = {
  confirmed_loss: "loss_detected",
  potential_exposure: "watch",
  accounting_anomaly: "action_required",
  no_loss_anomaly: "watch",
}

type Draft = Omit<DiagnosisFinding, "priority" | "verdict" | "atRiskCents">

function finish(d: Draft): DiagnosisFinding {
  const recoverableCents = Math.max(0, Math.round(d.recoverableCents))
  const unrecoverableCents = Math.max(0, Math.round(d.unrecoverableCents))
  const base = { ...d, recoverableCents, unrecoverableCents, atRiskCents: recoverableCents + unrecoverableCents }
  return { ...base, verdict: VERDICT_OF[d.nature], priority: priorityOf(base) }
}

type SentinelText = {
  nature: DiagnosisNature
  actor: DiagnosisActor
  urgency: DiagnosisUrgency
  text: string
  next: string
  /** The excess sits with a beneficiary (a reversal can reach it). */
  recoverable: boolean
}

// Keyed by string, not MoneyInvariantCode: a code added to the sentinel later (e.g. by #45) still gets a generic text.
const SENTINEL: Record<string, SentinelText> = {
  refunds_exceed_charge: {
    nature: "accounting_anomaly",
    actor: "person",
    urgency: "now",
    text: "Le registre montre plus de remboursements que le montant payé.",
    next: "Comparer avec les remboursements Stripe (doublon d'enregistrement ou double remboursement réel).",
    recoverable: false,
  },
  paid_more_than_payable: {
    nature: "accounting_anomaly",
    actor: "person",
    urgency: "days",
    text: "Un bénéficiaire a reçu plus que ce qui lui reste dû après remboursements.",
    next: "Reprise (reversal) du surplus après vérification ; ne jamais relancer le versement.",
    recoverable: true,
  },
  several_transfers_one_role: {
    nature: "accounting_anomaly",
    actor: "person",
    urgency: "now",
    text: "Plusieurs virements enregistrés pour le même rôle : double paiement probable.",
    next: "Identifier le virement en trop dans Stripe et le reprendre.",
    recoverable: true,
  },
  paid_on_two_rails: {
    nature: "accounting_anomaly",
    actor: "person",
    urgency: "now",
    text: "Payé à la fois par Lightning et par Connect.",
    next: "Reprendre le paiement en double sur l'un des deux rails.",
    recoverable: true,
  },
  paid_after_dispute_opened: {
    nature: "potential_exposure",
    actor: "person",
    urgency: "days",
    text: "Un versement est parti après l'ouverture d'un litige.",
    next: "Suivre le litige ; préparer la reprise s'il est perdu.",
    recoverable: true,
  },
  success_without_ledger: {
    nature: "accounting_anomaly",
    actor: "person",
    urgency: "days",
    text: "Un virement réussi n'a pas de ligne au registre.",
    next: "Rapprocher avec Stripe et compléter le registre.",
    recoverable: false,
  },
  ledger_transfer_without_success: {
    nature: "accounting_anomaly",
    actor: "person",
    urgency: "days",
    text: "Le registre montre un virement que les tentatives ne confirment pas.",
    next: "Rapprocher avec Stripe.",
    recoverable: false,
  },
  paid_on_closed_order: {
    nature: "potential_exposure",
    actor: "person",
    urgency: "days",
    text: "De l'argent est parti sur une commande clôturée sans remboursement enregistré.",
    next: "Vérifier pourquoi la commande est clôturée et si une reprise est due.",
    recoverable: true,
  },
  pending_attempt_on_closed_order: {
    nature: "no_loss_anomaly",
    actor: "engine",
    urgency: "weeks",
    text: "Un versement en attente subsiste sur une commande clôturée (il ne partira pas).",
    next: "Le moteur doit l'annuler (supersede) ; sinon nettoyage manuel.",
    recoverable: false,
  },
  clawback_exceeds_paid: {
    nature: "accounting_anomaly",
    actor: "person",
    urgency: "weeks",
    text: "Le registre réclame plus que ce qui a été versé (aucun argent n'a bougé).",
    next: "Corriger la reprise surévaluée au registre.",
    recoverable: false,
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
  const settlement = (input.paymentSettlementStatus ?? "").toUpperCase()
  const tax = Math.max(0, input.taxCents ?? 0)
  const vatOwed = charged > 0 ? Math.round((tax * Math.max(0, charged - refunded)) / charged) : 0
  const lastClawbackAt = input.ledger
    .filter((r) => r.entryType === "CLAWBACK")
    .reduce<Date | null>((m, r) => (m === null || r.createdAt > m ? r.createdAt : m), null)
  // A recovery still inside its retry window explains an over-payment for a few days: exposure, not a loss.
  const recoveryRunning =
    settlement === "REFUND_PENDING_CLAWBACK" &&
    (lastClawbackAt === null || input.now.getTime() - lastClawbackAt.getTime() <= STUCK_CLAWBACK_DAYS * DAY)
  const flowEvidence = [
    `payé ${eur(charged)}`,
    `remboursé ${eur(refunded)} (${input.refunds.length} remboursement(s))`,
    ...Object.entries(byRole).map(([r, c]) => `net sorti ${r} ${eur(c)}`),
  ]
  const legionNet = Math.max(0, byRole.LEGION_SPONSOR ?? 0)
  // Positive net per role = money that sits with one of our beneficiaries: a Stripe reversal can reach it (subject to
  // the account's balance, which is not known here). The Légion sponsor is NOT reachable today (no reversal path).
  const reachableOut = Object.entries(byRole)
    .filter(([r]) => r !== "LEGION_SPONSOR")
    .reduce((s, [, c]) => s + Math.max(0, c), 0)

  // 1. The sentinel's rules, explained and classified.
  for (const v of evaluateOrderMoneyInvariants(input)) {
    const t: SentinelText = SENTINEL[v.code as MoneyInvariantCode] ?? {
      nature: "accounting_anomaly",
      actor: "person",
      urgency: "days",
      text: `Règle financière enfreinte (${v.code}) : ${v.detail}.`,
      next: "Examiner la commande avec le rapport money-invariants.",
      recoverable: false,
    }
    const over =
      v.actualCents !== undefined && v.expectedCents !== undefined ? Math.max(0, v.actualCents - v.expectedCents) : 0
    const softened = v.code === "paid_more_than_payable" && recoveryRunning
    findings.push(
      finish({
        code: `invariant:${v.code}`,
        nature: softened ? "potential_exposure" : t.nature,
        actor: softened ? "engine" : t.actor,
        urgency: t.urgency,
        explanation: `${t.text}${v.role ? ` (rôle ${v.role})` : ""}${over > 0 ? ` Écart : ${eur(over)}.` : ""}`,
        reasoning:
          `Règle « ${v.code} » du contrôle des invariants : ${v.detail}.` +
          (softened ? " Une reprise est en cours depuis moins de 7 jours : l'écart peut se résorber seul." : ""),
        evidence: [
          ...(v.expectedCents !== undefined ? [`attendu ${eur(v.expectedCents)}`] : []),
          ...(v.actualCents !== undefined ? [`constaté ${eur(v.actualCents)}`] : []),
        ],
        nextStep: softened ? "Laisser la reprise se poursuivre ; vérifier dans 7 jours." : t.next,
        recoverableCents: t.recoverable ? over : 0,
        unrecoverableCents: t.recoverable ? 0 : over,
      }),
    )
  }

  // 2. Platform floor: what left (payouts net of clawbacks + refunds) above what the buyer paid.
  if (charged > 0 && kept < -TOLERANCE_CENTS) {
    const deficit = -kept
    const recoverable = Math.min(deficit, reachableOut)
    findings.push(
      finish({
        code: "platform_below_floor",
        nature: recoveryRunning ? "potential_exposure" : "confirmed_loss",
        actor: recoveryRunning ? "engine" : "person",
        urgency: recoveryRunning ? "days" : "now",
        explanation:
          `Affisell a financé cette commande : payé ${eur(charged)}, remboursé ${eur(refunded)}, ` +
          `sorti vers les bénéficiaires ${eur(netOut)} — solde ${eur(kept)}.`,
        reasoning:
          "Ce qui est sorti (versements nets des reprises + remboursements) dépasse ce que l'acheteur a payé : " +
          "la différence vient du solde d'Affisell. " +
          (recoveryRunning
            ? "Une reprise est en cours depuis moins de 7 jours : perte seulement si elle échoue. "
            : "Aucune reprise en cours : la perte est établie par les données. ") +
          "Non pris en compte : frais Stripe et frais de litige (la perte réelle est au moins celle-ci). " +
          "Récupérable = ce qui est encore chez un bénéficiaire joignable par reprise Stripe (sous réserve de son solde).",
        evidence: flowEvidence,
        nextStep: recoveryRunning
          ? "Laisser la reprise se poursuivre ; vérifier dans 7 jours."
          : "Identifier le bénéficiaire payé en trop (détail par rôle) et décider d'une reprise.",
        recoverableCents: recoverable,
        unrecoverableCents: deficit - recoverable,
      }),
    )
  } else if (charged > 0 && tax > 0 && kept < vatOwed - TOLERANCE_CENTS) {
    // 2b. Invisible loss: above the floor, but what Affisell kept does not even cover the VAT it owes on the sale.
    findings.push(
      finish({
        code: "vat_not_covered",
        nature: "potential_exposure",
        actor: "person",
        urgency: "weeks",
        explanation: `Ce qu'Affisell conserve (${eur(kept)}) ne couvre pas la TVA due sur la vente (${eur(vatOwed)}).`,
        reasoning:
          "La TVA encaissée n'appartient pas à Affisell : elle est due à l'État. Si les versements la consomment, la perte " +
          "n'apparaît qu'à la déclaration. Estimation proportionnelle au non-remboursé ; à confirmer par la comptabilité.",
        evidence: [...flowEvidence, `TVA de la commande ${eur(tax)}`],
        nextStep: "Vérifier la répartition (frais de catégorie, commission) de cette commande ; avis comptable si récurrent.",
        recoverableCents: 0,
        unrecoverableCents: vatOwed - kept,
      }),
    )
  }

  // 3. Légion sponsor override paid on an order that was later refunded / closed.
  if (legionNet > 0 && (refunded > 0 || closed)) {
    const share = charged > 0 ? Math.min(legionNet, Math.floor((legionNet * Math.min(refunded, charged)) / charged)) : 0
    const exposure = closed ? legionNet : share
    if (exposure > 0) {
      findings.push(
        finish({
          code: "legion_override_not_reclaimed",
          nature: "potential_exposure",
          actor: "person",
          urgency: "weeks",
          explanation:
            `Bonus parrain Légion versé (${eur(legionNet)}) sur une commande ${closed ? "clôturée" : "partiellement remboursée"} ; ` +
            `il n'est pas repris aujourd'hui (exposition ${eur(exposure)}).`,
          reasoning:
            "Le moteur de reprise ne connaît pas le rôle parrain : sans politique décidée, ce montant reste acquis au parrain. " +
            "Exposition = part proportionnelle au remboursement (totale si la commande est clôturée).",
          evidence: [`LEGION_OVERRIDE net ${eur(legionNet)}`, `remboursé ${eur(refunded)} sur ${eur(charged)}`],
          nextStep: "Politique de reprise à décider (voir étude Légion) ; aucune action automatique.",
          recoverableCents: 0,
          unrecoverableCents: exposure,
        }),
      )
    }
  }

  // 4. Held and stale transfer legs.
  for (const a of input.attempts) {
    if (a.status !== "PENDING") continue
    const d = input.attemptDetails?.find((x) => x.role === a.role)
    const code = d?.errorCode ?? null
    if (code && (HELD_TRANSFER_CODES as readonly string[]).includes(code)) {
      findings.push(
        finish({
          code: `held_leg:${code}`,
          nature: "accounting_anomaly",
          actor: "person",
          urgency: "days",
          explanation: `Le versement ${a.role} (${eur(a.amountCents)}) est retenu : Stripe montre déjà de l'argent pour ce rôle (${code}).`,
          reasoning:
            "Le moteur refuse de payer une jambe pour laquelle Stripe montre déjà un virement : il protège contre un double " +
            "paiement. Soit le versement a déjà eu lieu (à enregistrer), soit un virement en trop existe (à reprendre : il est " +
            "chez le bénéficiaire, donc récupérable).",
          evidence: [`TransferAttempt ${a.role} PENDING`, `code ${code}`],
          nextStep: "Reprendre le virement en trop ou enregistrer le versement comme payé ; ne jamais relancer le versement.",
          recoverableCents: a.amountCents,
          unrecoverableCents: 0,
        }),
      )
    } else if (!closed && d && input.now.getTime() - d.createdAt.getTime() > STALE_PENDING_DAYS * DAY) {
      const days = Math.floor((input.now.getTime() - d.createdAt.getTime()) / DAY)
      findings.push(
        finish({
          code: "stale_pending_leg",
          nature: "no_loss_anomaly",
          actor: d.attempts > 0 ? "person" : "engine",
          urgency: "weeks",
          explanation:
            `Le versement ${a.role} (${eur(a.amountCents)}) attend depuis ${days} jours` +
            (code ? ` (dernier code : ${code}).` : d.attempts > 0 ? ` après ${d.attempts} essais.` : " sans essai."),
          reasoning:
            "L'argent n'est pas sorti : aucune perte pour Affisell, mais un bénéficiaire attend son dû (risque de réclamation).",
          evidence: [`créé le ${d.createdAt.toISOString().slice(0, 10)}`, `${d.attempts} essai(s)`],
          nextStep:
            d.attempts > 0
              ? "Lire le code d'erreur : compte Connect incomplet, retenue de libération ou litige."
              : "Vérifier que le job process-transfers tourne et que la commande est libérable.",
          recoverableCents: 0,
          unrecoverableCents: 0,
        }),
      )
    }
  }

  // 5. Refund recovery that does not finish.
  if (settlement === "REFUND_PENDING_CLAWBACK") {
    const outstanding = Math.max(0, reachableOut - Math.max(0, charged - refunded))
    findings.push(
      finish({
        code: "refund_clawback_pending",
        nature: recoveryRunning ? "potential_exposure" : "confirmed_loss",
        actor: recoveryRunning ? "engine" : "person",
        urgency: recoveryRunning ? "days" : "now",
        explanation: recoveryRunning
          ? "La reprise suite au remboursement est en cours ; le moteur réessaie."
          : `La reprise suite au remboursement n'aboutit pas depuis plus de ${STUCK_CLAWBACK_DAYS} jours.`,
        reasoning:
          "Le remboursement est parti mais les bénéficiaires n'ont pas tous rendu leur part. " +
          (recoveryRunning ? "Les essais continuent." : "Plus aucune reprise récente : le moteur est bloqué (cas corrigé par #45)."),
        evidence: [
          ...flowEvidence,
          lastClawbackAt ? `dernière reprise le ${lastClawbackAt.toISOString().slice(0, 10)}` : "aucune reprise enregistrée",
        ],
        nextStep: recoveryRunning
          ? "Rien à faire tant que les essais continuent."
          : "Comparer le montant demandé et le montant réellement viré, puis reprendre à la main.",
        recoverableCents: outstanding,
        unrecoverableCents: 0,
      }),
    )
  }

  // 6. Goods left for an order the money side closed (#68 class): the buyer got the money back AND the parcel.
  const shippedAt = input.shipment?.shippedAt ?? null
  const tracking = (input.shipment?.trackingNumber ?? "").trim()
  if (closed && (shippedAt || tracking) && refunded > 0) {
    const purchase = Math.max(0, Math.round(input.shipment?.autoBuyCostCents ?? 0))
    findings.push(
      finish({
        code: "goods_shipped_on_closed_order",
        nature: "potential_exposure",
        actor: "person",
        urgency: "days",
        explanation:
          `Marchandise expédiée${tracking ? ` (suivi ${tracking})` : ""} alors que la commande est fermée et remboursée ` +
          `(${eur(refunded)}) : l'acheteur a l'argent ET le colis.` +
          (purchase > 0 ? ` Affisell a payé ${eur(purchase)} au fournisseur pour cet achat.` : ""),
        reasoning:
          "Une expédition après une annulation ou un remboursement n'est pas une perte d'argent enregistrée (le plancher " +
          "ne la voit pas), mais une perte de marchandise : soit le fournisseur l'assume (il a été repris), soit Affisell (achat " +
          "automatique déjà payé). Montant à risque = ce qu'Affisell a payé pour l'achat, quand on le connaît.",
        evidence: [
          shippedAt ? `expédiée le ${shippedAt.toISOString().slice(0, 10)}` : "numéro de suivi présent",
          `remboursé ${eur(refunded)} sur ${eur(charged)}`,
          `statut ${input.status ?? "?"} / ${input.paymentSettlementStatus ?? "?"}`,
        ],
        nextStep: "Demander le retour du colis à l'acheteur (ou au transporteur), ou faire assumer la perte au fournisseur.",
        // The goods can still be recovered (return / interception): recoverable, not lost.
        recoverableCents: purchase,
        unrecoverableCents: 0,
      }),
    )
  }

  // 7. Open dispute.
  if (input.disputes.some((d) => d.status === "dispute_open")) {
    const atStake = Math.max(0, charged - refunded)
    const reachable = Math.min(atStake, reachableOut)
    findings.push(
      finish({
        code: "dispute_open",
        nature: "potential_exposure",
        actor: "person",
        urgency: "now",
        explanation: `Un litige est ouvert sur le paiement (${eur(atStake)} en jeu).`,
        reasoning:
          "Si le litige est perdu, Stripe reprend le montant contesté plus des frais ; les versements déjà partis devront être " +
          "repris (récupérable), le reste est perdu. L'échéance de réponse est courte.",
        evidence: ["litige ouvert", `non remboursé ${eur(atStake)}`],
        nextStep: "Répondre au litige dans Stripe avant l'échéance ; les versements restent retenus.",
        recoverableCents: reachable,
        unrecoverableCents: atStake - reachable,
      }),
    )
  }

  findings.sort((a, b) => b.priority - a.priority || RANK[b.verdict] - RANK[a.verdict] || b.atRiskCents - a.atRiskCents)
  const verdict = findings.reduce<DiagnosisVerdict>((v, f) => (RANK[f.verdict] > RANK[v] ? f.verdict : v), "healthy")
  return {
    orderId: input.orderId,
    verdict,
    headline: findings[0] ? `${findings[0].explanation} → ${findings[0].nextStep}` : null,
    flows: {
      chargedCents: charged,
      refundedCents: refunded,
      netOutByRole: byRole,
      platformKeptCents: kept,
      vatOwedCents: vatOwed,
    },
    findings,
    atRiskCents: findings.reduce((m, f) => Math.max(m, f.atRiskCents), 0),
    priority: findings.reduce((m, f) => Math.max(m, f.priority), 0),
  }
}

/** Portfolio view: the work queue. Orders ranked by priority, with totals per cause and per nature. */
export function summarizeDiagnoses(diagnoses: ReadonlyArray<OrderMoneyDiagnosis>): {
  orders: number
  byVerdict: Record<DiagnosisVerdict, number>
  atRiskCents: number
  /** Per nature, the largest exposure of each order counted once. */
  byNature: Record<DiagnosisNature, { orders: number; atRiskCents: number; recoverableCents: number }>
  byCode: Array<{ code: string; orders: number; atRiskCents: number }>
  queue: Array<{ orderId: string; priority: number; verdict: DiagnosisVerdict; atRiskCents: number; headline: string | null }>
} {
  const byVerdict: Record<DiagnosisVerdict, number> = { healthy: 0, watch: 0, action_required: 0, loss_detected: 0 }
  const byNature: Record<DiagnosisNature, { orders: number; atRiskCents: number; recoverableCents: number }> = {
    confirmed_loss: { orders: 0, atRiskCents: 0, recoverableCents: 0 },
    potential_exposure: { orders: 0, atRiskCents: 0, recoverableCents: 0 },
    accounting_anomaly: { orders: 0, atRiskCents: 0, recoverableCents: 0 },
    no_loss_anomaly: { orders: 0, atRiskCents: 0, recoverableCents: 0 },
  }
  const codes = new Map<string, { orders: number; atRiskCents: number }>()
  for (const d of diagnoses) {
    byVerdict[d.verdict] += 1
    const perNature = new Map<DiagnosisNature, DiagnosisFinding>()
    for (const f of d.findings) {
      const c = codes.get(f.code) ?? { orders: 0, atRiskCents: 0 }
      c.orders += 1
      c.atRiskCents += f.atRiskCents
      codes.set(f.code, c)
      const prev = perNature.get(f.nature)
      if (!prev || f.atRiskCents > prev.atRiskCents) perNature.set(f.nature, f)
    }
    for (const [nature, f] of perNature) {
      byNature[nature].orders += 1
      byNature[nature].atRiskCents += f.atRiskCents
      byNature[nature].recoverableCents += f.recoverableCents
    }
  }
  return {
    orders: diagnoses.length,
    byVerdict,
    atRiskCents: diagnoses.reduce((s, d) => s + d.atRiskCents, 0),
    byNature,
    byCode: [...codes.entries()]
      .map(([code, v]) => ({ code, ...v }))
      .sort((a, b) => b.atRiskCents - a.atRiskCents || b.orders - a.orders),
    queue: diagnoses
      .filter((d) => d.verdict !== "healthy")
      .slice()
      .sort((a, b) => b.priority - a.priority || b.atRiskCents - a.atRiskCents)
      .slice(0, 50)
      .map((d) => ({ orderId: d.orderId, priority: d.priority, verdict: d.verdict, atRiskCents: d.atRiskCents, headline: d.headline })),
  }
}
