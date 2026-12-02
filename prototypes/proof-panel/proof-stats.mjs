/**
 * PROTOTYPE ISOLÉ — panneau de preuve (Session C, 02/12/2026).
 *
 * Noyau de calcul pur, sans dépendance, sans accès réseau ni base de données. Il ne lit JAMAIS de données réelles :
 * toutes les entrées viennent de `simulateScenario` (graine fixe → résultats reproductibles) ou des tests.
 * Rien ici n'est branché dans l'application. Les seuils sont des PROPOSITIONS expérimentales, pas des règles validées.
 *
 * Contenu :
 *  - générateur pseudo-aléatoire à graine (mulberry32) ;
 *  - Kaplan-Meier avec censure à droite + quantiles + intervalle bootstrap ;
 *  - fourchette de livraison avec règle de précision (pas de seuil fixe de commandes) ;
 *  - taux : postérieure bêta (borne basse de l'intervalle crédible) et intervalle de Wilson ;
 *  - calibration : couverture observée et test binomial unilatéral ;
 *  - confrontation déclaration / mesure ;
 *  - niveaux de provenance des médias et ce que chacun NE prouve PAS.
 */

// ---------------------------------------------------------------------------------------------------------------
// Aléatoire reproductible
// ---------------------------------------------------------------------------------------------------------------

export function mulberry32(seed) {
  let a = seed >>> 0
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function normal(rand) {
  // Box-Muller
  let u = 0
  while (u === 0) u = rand()
  const v = rand()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

// ---------------------------------------------------------------------------------------------------------------
// Kaplan-Meier (durées en jours ; event = 1 livré, 0 censuré : encore en route, ou annulé avant livraison)
// ---------------------------------------------------------------------------------------------------------------

/** @returns {{t:number,S:number,atRisk:number,events:number}[]} marches de la fonction de survie (S = P(délai > t)) */
export function kaplanMeier(times, events) {
  if (times.length !== events.length) throw new Error("times/events length mismatch")
  const idx = times.map((t, i) => i).sort((i, j) => times[i] - times[j] || events[j] - events[i])
  let atRisk = times.length
  let S = 1
  const steps = []
  let k = 0
  while (k < idx.length) {
    const t = times[idx[k]]
    let d = 0
    let c = 0
    while (k < idx.length && times[idx[k]] === t) {
      if (events[idx[k]]) d += 1
      else c += 1
      k += 1
    }
    if (d > 0) {
      S *= 1 - d / atRisk
      steps.push({ t, S, atRisk, events: d })
    }
    atRisk -= d + c
  }
  return steps
}

/**
 * Plus petit t tel que F(t) = 1 − S(t) ≥ p. `null` quand la courbe n'atteint jamais ce niveau : la queue n'est PAS
 * estimable (trop de colis encore en route ou jamais livrés) — on ne l'invente pas.
 */
export function kmQuantile(steps, p) {
  for (const s of steps) if (1 - s.S >= p - 1e-12) return s.t
  return null
}

export function quantileSorted(sorted, q) {
  if (sorted.length === 0) return null
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

/** Intervalle bootstrap percentile du quantile p de Kaplan-Meier. undefinedShare = part des tirages sans quantile. */
export function bootstrapKmQuantileCI(times, events, p, { B = 400, level = 0.9, seed = 1 } = {}) {
  const rand = mulberry32(seed)
  const n = times.length
  const qs = []
  let undef = 0
  for (let b = 0; b < B; b += 1) {
    const t = new Array(n)
    const e = new Array(n)
    for (let i = 0; i < n; i += 1) {
      const j = Math.floor(rand() * n)
      t[i] = times[j]
      e[i] = events[j]
    }
    const q = kmQuantile(kaplanMeier(t, e), p)
    if (q === null) undef += 1
    else qs.push(q)
  }
  qs.sort((a, b) => a - b)
  const a = (1 - level) / 2
  return { lo: quantileSorted(qs, a), hi: quantileSorted(qs, 1 - a), undefinedShare: undef / B }
}

// ---------------------------------------------------------------------------------------------------------------
// Fourchette de livraison — règle de PRÉCISION (proposition expérimentale)
// ---------------------------------------------------------------------------------------------------------------

export const DELIVERY_RULE = Object.freeze({
  pLow: 0.1,
  pHigh: 0.9, // fourchette = 80 % des livraisons
  maxCiWidthDays: 2, // chaque borne connue à 2 jours près (IC bootstrap 90 %)
  maxUndefinedShare: 0.05, // au-delà, la queue n'est pas estimable de façon stable
  bootstrap: 400,
})

/**
 * @param {{days:number, delivered:boolean}[]} obs durées observées (livrées) ou censurées (en route, annulées)
 * @returns statut 'shown' | 'imprecise' | 'tail_unknown' | 'no_data' + valeurs
 */
export function deliveryWindow(obs, rule = DELIVERY_RULE, seed = 7) {
  const n = obs.length
  const delivered = obs.filter((o) => o.delivered).length
  if (n === 0 || delivered === 0) return { status: "no_data", n, delivered }
  const times = obs.map((o) => o.days)
  const events = obs.map((o) => (o.delivered ? 1 : 0))
  const km = kaplanMeier(times, events)
  const lo = kmQuantile(km, rule.pLow)
  const hi = kmQuantile(km, rule.pHigh)
  const base = { n, delivered, censored: n - delivered, lo, hi }
  if (hi === null || lo === null) return { ...base, status: "tail_unknown" }
  const ciLo = bootstrapKmQuantileCI(times, events, rule.pLow, { B: rule.bootstrap, seed })
  const ciHi = bootstrapKmQuantileCI(times, events, rule.pHigh, { B: rule.bootstrap, seed: seed + 1 })
  const widthLo = ciLo.lo === null ? Infinity : ciLo.hi - ciLo.lo
  const widthHi = ciHi.lo === null ? Infinity : ciHi.hi - ciHi.lo
  const stable = ciHi.undefinedShare <= rule.maxUndefinedShare && ciLo.undefinedShare <= rule.maxUndefinedShare
  const precise = widthLo <= rule.maxCiWidthDays && widthHi <= rule.maxCiWidthDays && stable
  return { ...base, ciLo, ciHi, widthLo, widthHi, status: precise ? "shown" : "imprecise" }
}

/** Distribution simple (histogramme en jours entiers) des livraisons observées, pour l'affichage. */
export function histogram(obs, maxDay = 14) {
  const bins = new Array(maxDay + 1).fill(0)
  for (const o of obs) if (o.delivered) bins[Math.min(maxDay, Math.max(0, Math.round(o.days)))] += 1
  return bins
}

// ---------------------------------------------------------------------------------------------------------------
// Taux : bêta-binomial et Wilson
// ---------------------------------------------------------------------------------------------------------------

function logGamma(x) {
  // Lanczos
  const g = 7
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7]
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x)
  x -= 1
  let a = c[0]
  const t = x + g + 0.5
  for (let i = 1; i < g + 2; i += 1) a += c[i] / (x + i)
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a)
}

function betacf(a, b, x) {
  const MAXIT = 200
  const EPS = 3e-14
  const FPMIN = 1e-300
  let qab = a + b
  let qap = a + 1
  let qam = a - 1
  let c = 1
  let d = 1 - (qab * x) / qap
  if (Math.abs(d) < FPMIN) d = FPMIN
  d = 1 / d
  let h = d
  for (let m = 1; m <= MAXIT; m += 1) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    h *= d * c
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    const del = d * c
    h *= del
    if (Math.abs(del - 1) < EPS) break
  }
  return h
}

/** Fonction bêta incomplète régularisée I_x(a, b). */
export function betaCdf(x, a, b) {
  if (x <= 0) return 0
  if (x >= 1) return 1
  const lbt = logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  const bt = Math.exp(lbt)
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b
}

export function betaQuantile(p, a, b) {
  let lo = 0
  let hi = 1
  for (let i = 0; i < 80; i += 1) {
    const mid = (lo + hi) / 2
    if (betaCdf(mid, a, b) < p) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

export const RATE_RULE = Object.freeze({ level: 0.9, maxHalfWidth: 0.05, priorStrength: 4 })

/**
 * Taux « à l'heure » (ou de retour) : postérieure Beta(prior + succès, prior + échecs). L'a priori vient de la
 * catégorie (moyenne `priorMean`) avec un poids de `priorStrength` commandes. On affiche la BORNE BASSE de
 * l'intervalle crédible — jamais « 100 % » sur 3 commandes.
 */
export function rateEstimate(successes, n, priorMean, rule = RATE_RULE) {
  const a = priorMean * rule.priorStrength + successes
  const b = (1 - priorMean) * rule.priorStrength + (n - successes)
  const alpha = (1 - rule.level) / 2
  const lower = betaQuantile(alpha, a, b)
  const upper = betaQuantile(1 - alpha, a, b)
  const halfWidth = (upper - lower) / 2
  return { n, successes, mean: a / (a + b), lower, upper, halfWidth, status: halfWidth <= rule.maxHalfWidth ? "shown" : "imprecise" }
}

export function wilson(k, n, z = 1.96) {
  if (n === 0) return { lo: 0, hi: 1 }
  const p = k / n
  const den = 1 + (z * z) / n
  const centre = (p + (z * z) / (2 * n)) / den
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den
  return { lo: Math.max(0, centre - half), hi: Math.min(1, centre + half) }
}

// ---------------------------------------------------------------------------------------------------------------
// Calibration de la fourchette
// ---------------------------------------------------------------------------------------------------------------

function logChoose(n, k) {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1)
}

/** P(X ≤ k) pour X ~ Binomiale(n, p) (exact). */
export function binomCdf(k, n, p) {
  let s = 0
  for (let i = 0; i <= k; i += 1) s += Math.exp(logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log(1 - p))
  return Math.min(1, s)
}

export const CALIBRATION_RULE = Object.freeze({ target: 0.8, alertP: 0.01, fixedWarn: 0.75, fixedSuspend: 0.65 })

/**
 * Couverture : part des livraisons tombées dans la fourchette annoncée. Deux lectures, toutes deux expérimentales :
 *  - test binomial unilatéral H0 « couverture = 80 % » : p < 0,01 → la fourchette est trop étroite (dépend de n) ;
 *  - seuils fixes 75 % / 65 % proposés au fondateur (indépendants de n : trop sévères à petit n, trop laxistes à grand n).
 */
export function calibration(hits, n, rule = CALIBRATION_RULE) {
  if (n === 0) return { n, coverage: null, status: "no_data" }
  const coverage = hits / n
  const pValue = binomCdf(hits, n, rule.target)
  const statistical = pValue < rule.alertP ? "too_narrow" : "consistent"
  const fixed = coverage < rule.fixedSuspend ? "suspend" : coverage < rule.fixedWarn ? "warn" : "ok"
  return { n, hits, coverage, pValue, statistical, fixed, ci: wilson(hits, n) }
}

// ---------------------------------------------------------------------------------------------------------------
// Déclaration vs mesure
// ---------------------------------------------------------------------------------------------------------------

/** Compare le délai DÉCLARÉ par le vendeur à la fourchette MESURÉE. Ne tranche jamais à la place de la mesure. */
export function declaredVsMeasured(declared, window) {
  if (!declared) return { kind: "no_declaration" }
  if (!window || window.status !== "shown") return { kind: "declaration_only", declared }
  if (declared.maxDays < window.lo) return { kind: "contradiction_optimistic", declared, measured: [window.lo, window.hi] }
  if (declared.minDays > window.hi) return { kind: "contradiction_pessimistic", declared, measured: [window.lo, window.hi] }
  return { kind: "consistent", declared, measured: [window.lo, window.hi] }
}

// ---------------------------------------------------------------------------------------------------------------
// Provenance des médias
// ---------------------------------------------------------------------------------------------------------------

/**
 * @param m {{ c2pa?: {valid:boolean, signer:string, edits:string[]}, uploaderRole:'supplier'|'buyer'|'creator'|'unknown',
 *   linkedDeliveredOrder?:boolean, consent?:boolean, aiEdited?:boolean, reconstruction?:boolean, affisellManifest?:boolean,
 *   duplicateOfOtherSeller?:boolean }}
 */
export function provenanceLevel(m) {
  const notProven = ["que l'objet photographié est celui qui vous sera expédié"]
  if (m.duplicateOfOtherSeller) {
    return { level: "doubtful", label: "Image déjà publiée ailleurs", proves: [], notProven: ["l'origine de cette image"] }
  }
  if (m.reconstruction) {
    return { level: "reconstruction", label: "Reconstitution", proves: ["qu'il s'agit d'une vue reconstruite à partir de prises"], notProven: ["l'aspect exact de l'objet", ...notProven] }
  }
  const proves = []
  if (m.affisellManifest) proves.push("qu'Affisell l'a publiée telle quelle, sans modification depuis le dépôt")
  if (m.aiEdited) {
    return { level: "ai_edited", label: "Retouchée (IA)", proves: [...proves, "que le fond ou la lumière ont été modifiés par un outil"], notProven: ["l'aspect exact de l'objet", ...notProven] }
  }
  if (m.c2pa?.valid) {
    return {
      level: "c2pa",
      label: "Historique certifié (C2PA)",
      proves: [...proves, `qu'un signataire (${m.c2pa.signer}) atteste sa création et ses retouches`],
      notProven: ["que la scène photographiée est authentique ou représentative", ...notProven],
    }
  }
  if ((m.uploaderRole === "buyer" || m.uploaderRole === "creator") && m.linkedDeliveredOrder && m.consent) {
    return { level: "customer", label: m.uploaderRole === "buyer" ? "Photo d'une cliente ou d'un client" : "Vidéo d'un créateur", proves: [...proves, "qu'elle a été déposée depuis une commande livrée, avec accord"], notProven: ["que la personne n'a pas utilisé une image trouvée ailleurs (contrôle d'empreinte seulement)"] }
  }
  if (m.uploaderRole === "supplier") {
    return { level: "supplier", label: "Déposée par le fournisseur", proves: [...proves, "qui l'a déposée"], notProven: ["qu'elle a été prise par le fournisseur", ...notProven] }
  }
  return { level: "unknown", label: "Origine non établie", proves, notProven: ["son origine"] }
}

// ---------------------------------------------------------------------------------------------------------------
// Scénarios SIMULÉS (aucune donnée réelle)
// ---------------------------------------------------------------------------------------------------------------

/** Délai simulé : log-normal (médiane `median` jours, dispersion `sigma`), plus une part de colis perdus/annulés. */
function simulateObs(rand, { n, median, sigma, inTransitShare, lostShare, ageMaxDays = 40 }) {
  const out = []
  for (let i = 0; i < n; i += 1) {
    const age = 1 + rand() * ageMaxDays // âge de la commande au moment du calcul
    const lost = rand() < lostShare
    const trueDays = median * Math.exp(sigma * normal(rand))
    if (lost) {
      out.push({ days: Math.min(age, 30), delivered: false, reason: "cancelled_or_lost" })
    } else if (rand() < inTransitShare || trueDays > age) {
      out.push({ days: Math.min(age, trueDays), delivered: false, reason: "in_transit" })
    } else {
      out.push({ days: Math.round(trueDays * 10) / 10, delivered: true })
    }
  }
  return out
}

export const SCENARIOS = Object.freeze({
  regular: {
    label: "Fournisseur régulier, beaucoup de commandes",
    sim: { n: 420, median: 7, sigma: 0.18, inTransitShare: 0.06, lostShare: 0.005 },
    declared: { minDays: 6, maxDays: 9 },
    onTime: { successes: 404, n: 420, priorMean: 0.85 },
    calibration: { hits: 87, n: 106 },
    media: { uploaderRole: "supplier", affisellManifest: true },
  },
  small: {
    label: "Produit récent, faible échantillon",
    sim: { n: 11, median: 7, sigma: 0.25, inTransitShare: 0.1, lostShare: 0 },
    declared: { minDays: 5, maxDays: 8 },
    onTime: { successes: 3, n: 3, priorMean: 0.85 },
    calibration: { hits: 0, n: 0 },
    category: { n: 900, median: 7.5, sigma: 0.22, inTransitShare: 0.05, lostShare: 0.01 },
    media: { uploaderRole: "buyer", linkedDeliveredOrder: true, consent: true, affisellManifest: true },
  },
  contradiction: {
    label: "Déclaration contredite par la mesure",
    sim: { n: 300, median: 11, sigma: 0.15, inTransitShare: 0.05, lostShare: 0.005 },
    declared: { minDays: 3, maxDays: 5 },
    onTime: { successes: 171, n: 300, priorMean: 0.85 },
    calibration: { hits: 66, n: 81 },
    media: { c2pa: { valid: true, signer: "Appareil photo du fournisseur", edits: ["recadrage"] }, uploaderRole: "supplier", affisellManifest: true },
  },
  heavyTail: {
    label: "Beaucoup de colis perdus ou annulés",
    sim: { n: 260, median: 8, sigma: 0.35, inTransitShare: 0.08, lostShare: 0.14 },
    declared: { minDays: 6, maxDays: 10 },
    onTime: { successes: 190, n: 260, priorMean: 0.85 },
    calibration: { hits: 50, n: 80 },
    media: { uploaderRole: "supplier", aiEdited: true, affisellManifest: true },
  },
  miscalibrated: {
    label: "Changement de transporteur : la fourchette ne tient plus",
    sim: { n: 380, median: 7, sigma: 0.18, inTransitShare: 0.05, lostShare: 0.005 },
    declared: { minDays: 6, maxDays: 9 },
    onTime: { successes: 330, n: 380, priorMean: 0.85 },
    calibration: { hits: 54, n: 93 },
    media: { uploaderRole: "unknown", duplicateOfOtherSeller: true },
  },
})

/** Calcule tout le panneau pour un scénario simulé. Même graine → même résultat. */
export function simulateScenario(key, seed = 2027) {
  const sc = SCENARIOS[key]
  if (!sc) throw new Error(`unknown scenario ${key}`)
  const rand = mulberry32(seed)
  const obs = simulateObs(rand, sc.sim)
  const window = deliveryWindow(obs, DELIVERY_RULE, seed)
  let fallback = null
  if (window.status !== "shown" && sc.category) {
    const catObs = simulateObs(mulberry32(seed + 99), sc.category)
    const cat = deliveryWindow(catObs, DELIVERY_RULE, seed + 99)
    if (cat.status === "shown") fallback = { ...cat, source: "category" }
  }
  return {
    key,
    label: sc.label,
    simulated: true,
    obs,
    histogram: histogram(obs),
    window,
    fallback,
    declared: sc.declared,
    comparison: declaredVsMeasured(sc.declared, window),
    onTime: rateEstimate(sc.onTime.successes, sc.onTime.n, sc.onTime.priorMean),
    calibration: calibration(sc.calibration.hits, sc.calibration.n),
    media: provenanceLevel(sc.media),
  }
}
