# Contrats intersessions de la continuité commerciale (#77) — C1, C2, C3, A1, A2

Session C, 02/12/2026. Branche `design/session-c-commerce-continuity`. **Rien n'est fusionné, déployé ni migré. Aucune branche de A, B ou D n'est modifiée.**

**Sources lues** :
- tête de #76 (`security/supplier-purchase-money-fence`, `5018fbd97`) ;
- #73 (`local/order-step3`) ;
- `main`.

**Décisions du fondateur (02/12) appliquées ici** :
1. Pendant la fermeture d'un canal, les produits impayables sont retirés de la découverte (listes, recherche, agent). La fiche reste accessible et affiche « Momentanément indisponible ».
2. Pour une commande en attente, aucun délai ferme et aucun remboursement automatique ne sont promis tant que A n'a pas fixé les règles.
3. Le seuil de 4 jours ne sert qu'à l'affichage. On n'en déduit jamais qu'une commande n'est pas partie.
4. La fusion de #77 attend la vérification de ces contrats.
5. La recherche visuelle ne bloque pas ce travail.

Chaque contrat précise :
- le type ;
- les valeurs possibles ;
- la source de vérité ;
- le comportement en cas d'erreur ;
- la compatibilité ascendante ;
- les tests ;
- le propriétaire.

---

## C1 — Prédicat serveur « annonce payable » pour la découverte (A + D ; C branche)

**Problème.** Le refus de paiement de #35/#76 (`assertCheckoutDeliverable`) fonctionne produit par produit, avec plusieurs requêtes par produit. L'avis `GET /api/checkout/deliverability?ids=` est limité à 50 identifiants et fait N requêtes. Aucun des deux ne peut filtrer une liste de 400 résultats de recherche ou un compteur de catégorie. Il faut donc un **filtre SQL**.

**Ce que C a déjà livré sur #77.** Le point de branchement unique, `lib/commerce/discovery-listing-where.ts`, est déjà relié aux 25 surfaces de découverte :
- accueil, rails et carrousels ;
- catalogue, recherche, catégories et leurs compteurs, facettes ;
- vitrines créateur (`/u/…`) et revendeur, Pulse ;
- ventes croisées de la fiche, alternatives d'un produit épuisé ;
- recherche de l'agent et de Dona.

Aujourd'hui il ne fait **rien** : `discoveryExclusion()` renvoie `null` et chaque requête reste **le même objet** (testé). L'activation tient en **une ligne** dans ce fichier.

**Ce qui n'est volontairement pas branché** (accès direct ou usage interne, liste testée) :
- la fiche produit et le sitemap (décision 1), la fiche de la boutique revendeur, les pages SEO par produit et leurs entrées de sitemap (`lib/seo-parasite.server.ts`) : la revue Vercel du 02/12 avait relevé qu'elles étaient branchées à tort ;
- le panier, le paiement, l'achat de l'agent et le paiement « blind » ;
- la liste de souhaits et ses alertes ;
- la liste « mes annonces » du vendeur (voir C3) ;
- les thèmes IA et le radar.

La recherche visuelle (`app/api/search/visual`) n'est pas branchée non plus, parce que #57 (B) modifie cette route. Elle le sera après la fusion de #57.

| Élément | Spécification |
|---|---|
| **Signature** | `export function unpurchasableProductWhere(env: Record<string, string \| undefined>): Prisma.ProductWhereInput \| null` |
| **Valeurs** | `null` : rien à masquer (aucun canal fermé, ou mode de paiement `off`/`warn`). Sinon, un filtre `Product` qui correspond aux produits que la barrière de paiement refuserait |
| **Emplacement proposé** | `lib/checkout/deliverability-where.ts` (A), à côté de `deliverability.ts`, et **pur** : il ne lit que l'`env` reçu, comme `supplierPurchaseDecision` |
| **Source de vérité** | La **même** politique que la barrière : `checkoutDeliverabilityMode` et `supplierPurchaseDecision(env, channel)` pour chaque canal. **Interdit** : une deuxième règle écrite à la main qui pourrait diverger |
| **Règle de sûreté** | **Sous-ensemble** : un produit masqué doit **toujours** être refusé par la barrière (`lineDeliverability(p).deliverable === false`). L'inverse n'est pas requis : un produit impayable que le SQL ne sait pas exprimer reste visible, et sa fiche dit « Momentanément indisponible » (fait sur #77). L'estimation par excès de `lib/supplier-purchase/impact.ts` **ne convient pas** : elle masquerait des produits payables |
| **Périmètre minimal (AutoDS)** | Canal `autods` fermé et AutoDS configuré : `{ importSource: { equals: "autods", mode: "insensitive" }, sourceProductId: { not: null }, NOT: { sourceProductId: "" } }`, identique à `resolveAutoDsProductId`. Cas `AUTODS_ALLOW_ANY_SOURCE_PRODUCT_ID=1` : tout `sourceProductId` non vide. Écart connu : un `sourceProductId` composé seulement d'espaces n'est pas exclu ; c'est sans danger, car le produit reste visible |
| **Autres canaux (best effort)** | `aliexpress` en `auto_buy` : `supplierLink: { isActive: true, autoBuyEnabled: true }`. Ce que le moteur choisit à l'exécution (`resolveFulfillmentDependency`) et les agents chinois **ne s'expriment pas en SQL** et restent visibles |
| **En cas d'erreur** | Le point de branchement de C **ne masque rien** si le fournisseur lève une exception. Pour l'affichage, mieux vaut une carte de trop que tout le catalogue masqué ; la barrière de paiement reste fermée par défaut. Un journal `[discovery-exclusion] provider_failed` est écrit |
| **Cache** | Le prédicat ne dépend que de l'env : les caches de l'accueil (`last-good`, `unstable_cache`) restent cohérents. Changer un canal demande un redéploiement de l'env, comme aujourd'hui |
| **Compatibilité** | Avant #35, `null` : rien ne change. Le mode `warn` donne aussi `null`, puisque la barrière ne refuse pas |
| **Tests attendus (A)** | 1. **Conformité** : pour chaque produit d'un jeu de test, `match(where, p)` ⇒ `!lineDeliverability(p).deliverable`. `lib/orders/where-eval.ts` de #73 évalue un `where` Prisma en mémoire, mais pas encore `mode: "insensitive"` ni les relations : il faut soit l'étendre, soit faire ce test sur une base PostgreSQL locale, comme `scripts/sql/test-*.ts`. 2. Tableau env → `null` / non nul. 3. Mutation : rouvrir le canal donne `null` |
| **Tests déjà en place (C)** | `commerce-continuity-robustness.test.ts` vérifie que le wrapper est neutre sans exclusion, que l'exclusion ne peut pas être écrasée par les clés de l'appelant (`AND`, pas une clause imbriquée), qu'un fournisseur qui échoue ne masque rien, que les 25 surfaces de découverte sont branchées, qu'aucun accès direct ne l'est (y compris une recherche d'annonce unique, `findFirst`/`findUnique`, à l'intérieur d'un fichier de découverte), et qu'aucun nouvel appel n'est laissé sans classement |
| **Activation (après accord)** | Dans `discovery-listing-where.ts` : `let provider = () => unpurchasableProductWhere(process.env)`. C'est un seul changement, réversible |
| **Propriétaires** | A : prédicat et test de conformité. D : sa place dans le Supplier Integration Hub (chaque nouveau connecteur déclare son canal). C : branchement (fait) et activation |

---

## C2 — Champ `attention` de la commande acheteur (A + B ; C affiche)

| Élément | Spécification |
|---|---|
| **Type** | `attention?: null \| "supplier_check" \| "refund_in_progress"` dans la réponse de `GET /api/account/orders/:id` et dans `BuyerOrderDetailDto` (`lib/buyer-order-detail-load.ts`, champ déjà optionnel sur #77) |
| **`supplier_check`** | Commande payée **non expédiée**, dont l'achat fournisseur attend un humain. Au moins l'un des cas suivants : (a) une ligne `SupplierPurchaseClaim` de la commande en `uncertain` ; (b) une ligne en `claimed` depuis plus de **N minutes** (N fixé par A ; proposition : 30, au-delà de tout délai d'envoi normal) ; (c) `autodsStatus` ∈ { `UNCERTAIN`, `MANUAL_REQUIRED` } ; (d) un canal fermé, avec une commande payée qui n'a pas pu être soumise (`supplier_purchase_blocked:*`) |
| **`refund_in_progress`** | Remboursement **décidé et envoyé** : un `OrderStripeRefund` en `pending` ou `succeeded`, et une commande pas encore marquée `refunded`. Jamais pour un remboursement seulement « envisagé » |
| **`null`** | Tout le reste, y compris une commande qui progresse normalement |
| **Source de vérité** | La machine d'états de A (`lib/orders/order-state-machine.ts`, #70/#73) et les réservations d'achat de #35/#76. C'est un **calcul en lecture**, sans colonne : aucune migration |
| **Interdits dans la réponse** | Le nom du canal ou du fournisseur, les montants internes, le code de raison brut, l'identifiant de la réservation |
| **En cas d'erreur** | Si le calcul échoue, A renvoie `null`, la commande se charge quand même et une ligne est journalisée. Côté C, une valeur inconnue (par exemple `"foo"`) est traitée comme `null`, car `buyerOrderSituation` ne réagit qu'aux deux valeurs connues |
| **Ordre de priorité** | `refund_in_progress` passe avant `supplier_check`. Une commande `refunded`, `cancelled`, livrée ou avec un suivi ne donne jamais `supplier_check` (côté C, testé) |
| **Ce que l'acheteur lit (C, fait)** | `supplier_check` : « Nous vérifions votre commande avec le fournisseur. Votre paiement est bien reçu. Avant l'envoi, votre commande demande une vérification de notre part. Vous n'avez rien à faire. » **Aucun délai, aucun remboursement automatique, aucun e-mail promis** (décision 2, testé dans les 8 langues). Le texte ne changera qu'après une règle écrite de A |
| **Compatibilité** | Champ optionnel. Sans lui (aujourd'hui), C affiche après 4 jours sans suivi : « Pas encore de numéro de suivi… Cela ne veut pas dire qu'elle n'est pas partie » (décision 3) |
| **Tests attendus (A)** | Table cas → valeur ; une commande `refunded` ne renvoie jamais `supplier_check` ; la réponse ne contient aucun des champs interdits (test de forme) |
| **Propriétaires** | A : règle et calcul. B : la projection des réservations d'achat (`claimed`/`uncertain`) et la sûreté de la réponse. C : affichage (fait) |

---

## C3 — État « vendable » côté vendeur et revendeur (D ; C affiche)

| Élément | Spécification |
|---|---|
| **Type** | `sellable: "sellable" \| "channel_closed" \| "unknown"` et `sellableReason?: "supplier_channel_closed" \| "fulfillment_unknown"` pour chaque annonce, dans `GET /api/store/my-listings` (revendeur) et dans la liste produits du fournisseur |
| **Source de vérité** | `lineDeliverability(productId)` de #35 en lot, ou C1 pour une liste longue. La même règle que le paiement, jamais une copie |
| **Valeurs** | `channel_closed` : la barrière refuserait le paiement. `unknown` : la recherche a échoué ; on n'affiche alors **rien d'alarmant**. `sellable` : sinon |
| **En cas d'erreur** | Toute la liste revient en `unknown` ; le tableau de bord se charge quand même |
| **Ce que C affichera** | Badge neutre (couleurs de marque, sans rouge) : « Non vendable pour le moment — canal fournisseur fermé ». Le bouton « Promouvoir / Partager » est désactivé avec la même explication. **Les annonces ne sont pas masquées au vendeur** |
| **Compatibilité** | Champ optionnel ; absent = comme aujourd'hui |
| **Tests attendus (D)** | La même réponse que la barrière pour un jeu de produits (natif, AutoDS avec canal fermé ou ouvert, AliExpress avec achat automatique) |
| **Propriétaires** | D : calcul et intégration au Supplier Integration Hub. C : badge et désactivation (après livraison du champ ; pas commencé, pour ne pas inventer l'API) |

---

## A1 — Barre de paiement mobile du panier (A, branche #35)

- **Défaut (lu sur #76)** : `checkout()` s'arrête sur `hasUnavailableLine`, mais `MobileCartCheckoutBar` reste **actif**. Sur mobile, le bouton ne fait donc rien. La version ordinateur est correcte.
- **Correctif** : `MobileCartCheckoutBar disabled={… || hasUnavailableLine}` et, dans ce cas, le libellé `cart.productTemporarilyUnavailable` (la clé existe déjà dans #35). Ligne actuelle : `disabled={checkoutBlocked || checkoutBelowMinimum || lines.length === 0}`.
- **Test** : rendu de la barre avec une ligne indisponible ⇒ `disabled`.
- **Propriétaire** : A. **C ne modifie pas `app/cart/page.tsx`.**

## A2 — Code machine pour l'achat rapide (A, branche #35)

- **Défaut (lu sur #76)** : `startFastCheckout` renvoie `message: data.message`, c'est-à-dire **le texte français du serveur**, et le code `PRODUCT_TEMPORARILY_UNAVAILABLE` est perdu.
- **Correctif** : renvoyer `{ ok: false, status: "unavailable", code: "PRODUCT_TEMPORARILY_UNAVAILABLE", unavailableProductIds }`, ou au minimum `message: data.error`.
- **Ce que C a déjà fait, compatible avec les deux formes** : quand un achat rapide est refusé, `buyNowWithoutLogin` reconnaît le code s'il est présent ; sinon, il **relit l'avis à jour**. S'il est impayable, il renvoie `{ kind: "temporarily_unavailable" }`, **n'ajoute pas le produit au panier** (avant : ajout, puis `/cart?checkout=1`, puis nouveau refus) et l'acheteur lit le message traduit. Avec A2, l'appel d'avis supplémentaire disparaît.
- **Test (C, fait)** : les deux formes sont couvertes. **Propriétaire du correctif** : A.

---

## Matrice de dépendances avant fusion

| #77 dépend de | Pour quoi | Bloque la fusion de #77 ? |
|---|---|---|
| #35 / #76 (route d'avis + barrière) | Le libellé de la fiche, le refus traduit | **Non** : sans la route, la fiche reste comme avant (`unknown`) |
| C1 (A) | Retirer réellement de la découverte | **Non** : le branchement est neutre tant que C1 n'existe pas |
| C2 (A + B) | Message exact « vérification fournisseur » | **Non** : repli sur les dates |
| C3 (D) | Badge vendeur | **Non** |
| A1, A2 (A) | Mobile du panier, achat rapide | **Non** pour #77 ; A1 est **requis avant d'activer `enforce` en production** |
| #57 (B) | Branchement de la recherche visuelle | Non |

---

## Checklist Preview (à faire dès que les déploiements reviennent — **rien de ceci n'est validé aujourd'hui**)

Environnement : Preview de #77, avec la branche de #35/#76 fusionnée en Preview ou testée ensemble, et la base de staging.

| # | Vérification | Mobile | Ordinateur |
|---|---|---|---|
| P1 | Fiche d'un produit AutoDS, canal fermé : étiquette « Momentanément indisponible », « Ajouter au panier » et « Acheter » désactivés, barre collante incluse, et aucun « Rupture de stock » | ☐ | ☐ |
| P2 | Même fiche, clic sur « Acheter » **avant** la réponse de l'avis (réseau ralenti) : message traduit, produit **absent** du panier, boutons qui s'éteignent | ☐ | ☐ |
| P3 | Fiche d'un produit natif : aucun changement visible ; l'appel `deliverability` répond `[]` | ☐ | ☐ |
| P4 | Avis en échec (bloquer la route dans les outils du navigateur) : la fiche reste comme avant, le paiement est refusé par le serveur avec un message traduit | ☐ | ☐ |
| P5 | Carte du catalogue, Discover et Pulse, « Acheter » sur un produit impayable : un message apparaît (aucun clic silencieux) | ☐ | ☐ |
| P6 | Paiement « blind » refusé : message traduit, **aucun code** à l'écran | ☐ | ☐ |
| P7 | Commande de test payée sans suivi depuis plus de 4 jours (données de staging) : encadré « Pas encore de numéro de suivi », lien vers le support, aucune promesse | ☐ | ☐ |
| P8 | Les 8 langues sur P1, P2, P6 et P7 (changer `affisell_locale`) : textes complets, rien de coupé sur un écran de 360 px | ☐ | ☐ |
| P9 | Lecteur d'écran (VoiceOver ou TalkBack) : l'encadré de commande est annoncé (`role="status"`), les boutons désactivés sont annoncés comme tels | ☐ | ☐ |
| P10 | Après activation de C1 (et seulement après) : le produit AutoDS est absent de l'accueil, de la recherche, des catégories, des compteurs et de l'agent, et sa fiche s'ouvre par lien direct | ☐ | ☐ |

## Matrice de validation réelle (production, **après** autorisation de fusion et de déploiement)

| Mesure | Comment | Seuil de succès | Validé |
|---|---|---|---|
| Refus de paiement `PRODUCT_TEMPORARILY_UNAVAILABLE` par jour | Journaux `[checkout-deliverability] refused` | En baisse après #77 (la fiche prévient avant) | ☐ |
| Clics « Acheter » sur un produit impayable | Futur événement `buy_blocked_unavailable` (épine S2, avec consentement) ; d'ici là, journaux serveur | Proche de 0 après C1 | ☐ |
| Tickets support « commande payée sans nouvelles » | Comptage manuel du support, 14 jours avant et après | Baisse | ☐ |
| Aucune régression des Core Web Vitals sur la fiche | Lighthouse CI et Vercel Analytics | LCP et INP de la fiche inchangés (±5 %) | ☐ |
| Aucun produit payable masqué (après C1) | Script en lecture seule à écrire par A (modèle : `report:listing-readiness`), qui croise les produits exclus avec `lineDeliverability` | 0 produit payable exclu | ☐ |

---

## Innovations (hors livraison obligatoire de #77) — valeur et dépendances

| Innovation | Valeur attendue (ordre de grandeur, hypothèses explicites) | Dépendances | Effort C |
|---|---|---|---|
| **Promesse de livraison honnête** : « Livré entre le X et le Y », calculée à partir des délais **constatés** (percentiles 20 et 80) par fournisseur et pays, affichée seulement à partir de 20 commandes livrées | Selon des études publiques du e-commerce, une date de livraison claire augmente la conversion de la fiche de quelques points ; **non mesuré chez Affisell**. Réduit les litiges « où est mon colis » | Dates d'envoi et de livraison fiables : machine d'états de A (#70/#73), journal d'événements S2 | 2 j front + 1 j calcul, quand les données existent |
| **Indice de fiabilité fournisseur** (part de commandes expédiées dans le délai déclaré, avec la taille de l'échantillon affichée, jamais une note sans base) | Oriente les revendeurs ; sert d'atout à l'agent d'achat | Calcul déjà conçu dans #24 (copilote, précision mesurée) ; décision fondateur pour l'affichage acheteur | 1,5 j |
| **Notifications d'attente** (push et e-mail) sur les mêmes situations que la page de commande (`supplier_check`, sans suivi) | Moins de contacts au support ; l'acheteur n'a pas à revenir vérifier | C2 (A + B), Web Push existant, préférences de notification ; **aucune promesse de délai** tant que la décision 2 tient | 1 j |
| **« Prévenez-moi quand il redevient disponible »** sur la fiche « Momentanément indisponible » | Transforme une visite perdue en intention mesurable (un signal de demande pour rouvrir le canal) | C1 pour savoir quand c'est rouvert ; consentement ; réutilise les alertes de prix de la liste de souhaits | 1,5 j |

À **3, 5 et 10 ans** : les agents d'achat compareront d'abord des engagements **vérifiables** (délais tenus, taux de litige). Les trois briques ci-dessus en sont la base de données ; c'est un actif qui prend de la valeur avec le volume.

## Revue du 02/12 avant fusion (agent de revue Vercel), corrigée

Deux remarques de l'agent de revue Vercel ont été vérifiées dans le code. Elles étaient **fondées** et sont corrigées :

1. **Annonces d'achat silencieuses sur les routes immersives.**
   - Le toaster global (Sonner) est démonté sur `isImmersiveBuyerRoute` : fiche produit, Discover, Pulse, Luxe…
   - Ce sont justement les endroits de l'achat en un geste : un message d'échec envoyé là disparaissait sans s'afficher.
   - **Correction** : un avis intégré à la page (`components/commerce/buy-now-notice.tsx`), monté avec la feuille d'identité que chaque appelant affiche déjà. Il porte `role="alert"`, se ferme d'un clic ou au bout de 6 s, utilise les couleurs de la marque et reste au-dessus de la barre d'achat mobile.
   - La fiche produit l'utilise aussi pour ses propres refus.
   - La seule exception est l'indication « choisissez un créneau » des réservations : elle était déjà muette sur la fiche avant #77. C'est signalé, et cela n'a pas été modifié.
2. **Fiches accessibles par lien direct, qui auraient été masquées après activation de C1.**
   - Sont concernées la fiche de la boutique revendeur (`loadResellerBoutiqueProductDetail`) et les pages SEO par produit, avec leur sitemap.
   - **Correction** : elles ne sont plus branchées.
   - Un test interdit désormais toute recherche d'annonce unique filtrée dans un fichier de découverte.

## Domaines personnalisés des marchands — traductions de l'avis d'achat (corrigé le 02/12, autorisation du fondateur)

- **Problème trouvé lors de la revue de compatibilité avec #16.** Sur un domaine marchand, le navigateur ne reçoit qu'une liste réduite de traductions (`lib/i18n-slim-client-messages.ts`), et `checkoutErrors` n'y figurait pas. L'avis d'achat (`BuyNowNotice`) affichait donc la **clé** à la place du texte : « checkoutErrors.dismiss » comme nom du bouton de fermeture pour les lecteurs d'écran, « checkoutErrors.productTemporarilyUnavailable » comme message.
- **Correctif.** `checkoutErrors` (≈ 0,5 Ko) est ajouté aux espaces de base des boutiques. Il couvre donc la fiche produit, la grille de la vitrine, `/store/…`, le panier et la page de confirmation. Les vitrines fournisseurs n'ont pas d'achat en un geste et ne sont pas concernées.
- **Test de non-régression** (`i18n-slim-client-messages.test.ts`). Il lit dans le code source les espaces utilisés par le hook d'achat, puis vérifie que chacun, avec ses quatre clés, est bien envoyé sur chaque surface de boutique capable d'acheter. Il échoue si le correctif est retiré (vérifié).
- **Compatibilité avec #16** :
  - 69 tests passent avec les deux PR fusionnées ensemble ;
  - un seul conflit, dans `use-listing-detail-controller.ts`, qui se résout mécaniquement : garder la ligne `useMessages()` de #16 et le bloc de disponibilité de #77 ;
  - #16 ne retire aucun espace utilisé par #77.
