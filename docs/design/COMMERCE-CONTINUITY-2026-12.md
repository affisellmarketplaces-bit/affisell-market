# Continuité de l'expérience commerciale quand un canal fournisseur est fermé (AutoDS)

> **Mise à jour du 02/12 (après-midi)** : les décisions du fondateur sont appliquées. La finalisation (achat rapide sans clic silencieux, branchement de la découverte, textes de commande sans promesse), les contrats C1, C2, C3, A1 et A2, la checklist Preview et la matrice de validation sont dans **`COMMERCE-CONTRACTS-2026-12.md`**. Les sections 4 et 5 ci-dessous sont remplacées par ce document.

Session C, 02/12/2026. Branche `design/session-c-commerce-continuity` (base `main`). Rien n'est fusionné, déployé ni migré. Les branches de A, B et D ne sont pas modifiées.

**Contexte**, d'après les revues de #76 dans le projet :
- #35 et #76 ferment par défaut le canal d'achat automatique `autods` ;
- le paiement refuse alors les produits AutoDS : `409 PRODUCT_TEMPORARILY_UNAVAILABLE`, avec `CHECKOUT_DELIVERABILITY_MODE=enforce` par défaut ;
- les commandes déjà payées et non soumises attendent un traitement manuel.

## 1. Ce que voit chaque utilisateur, parcours par parcours (code lu sur `main` et sur la tête de #76)

| Parcours | Aujourd'hui (#35/#76 fusionnées, canal fermé) | Gravité | Correction |
|---|---|---|---|
| **Catalogue, recherche, accueil, rails** | Les produits AutoDS restent affichés comme achetables | Moyenne : clics perdus, frustration | Décision fondateur (§5) ; contrat proposé (§4, C1) |
| **Fiche produit** | « Ajouter au panier » et « Acheter » actifs ; l'acheteur ne découvre le problème qu'au panier ou au paiement | **Haute** pour la conversion et la confiance | **Fait (C)** : la fiche lit l'avis du serveur. Les boutons sont désactivés et l'étiquette dit « Momentanément indisponible » (8 langues), **jamais « Rupture de stock »**. Avant la fusion de #35, la route n'existe pas : la fiche reste comme avant |
| **Panier, ordinateur** | Ligne signalée, bouton désactivé, explication (code de #35) | — | Correct |
| **Panier, mobile** | La barre de paiement mobile **n'est pas désactivée** quand une ligne est indisponible ; `checkout()` s'arrête alors **sans rien dire** (le bouton ne fait rien) | **Haute** sur mobile | **À corriger dans la branche de #35** (§4, A1). Je ne la modifie pas |
| **Achat rapide (« Acheter » sur la fiche)** | Affiche `data.message`, un texte français du serveur, quelle que soit la langue | Moyenne (traduction) | §4, A2 ; la fiche ne propose plus ce bouton pour un produit indisponible (fait) |
| **Paiement « blind »** | Affichait le **code brut** `PRODUCT_TEMPORARILY_UNAVAILABLE` comme message d'erreur | **Haute** (code technique montré à l'acheteur) | **Fait (C)** : message traduit (« Vous n'avez pas été débité… ») |
| **Boutique revendeur, « Acheter »** | Toast « Réessayez dans un instant » : faux, réessayer ne sert à rien | Moyenne | **Fait (C)** : message exact (la page est en français seulement, défaut préexistant §3) |
| **Agent d'achat** | « Impossible de préparer le paiement pour ce produit » (générique). L'agent continue aussi de **proposer** ces produits | Moyenne | Contrat C1 (exclure de ses résultats) ; message exact côté agent (backend, §4) |
| **Commande payée en attente d'intervention** (canal fermé après paiement, achat incertain, `MANUAL_REQUIRED`) | L'acheteur voit « Payée », **sans explication et sans limite de temps** | **Haute** pour la confiance et les litiges | **Fait (C), partiellement** : après 4 jours sans suivi, la page de commande explique la situation à partir des seules dates. Le message exact attend le contrat C2 |
| **Remboursement en cours** | Statut « Remboursée » seulement à la fin | Moyenne | Message prêt (« envoyé à votre banque, 5 à 10 jours ouvrés ») ; attend C2 |
| **Suivi incomplet** (expédié sans transporteur) | Pas de bloc de suivi | Faible | Couvert par le délai sans suivi |
| **Espace vendeur et revendeur** | Les fiches AutoDS invendables ne sont **signalées nulle part** | Moyenne (le revendeur promeut un produit invendable) | Contrat C3 ; badge prêt à brancher |

## 2. Changements réalisés (branche C)

- **`lib/commerce/listing-purchasability.ts`** : lecture de l'avis `GET /api/checkout/deliverability?ids=` (route de #35).
  - Mémoire de 60 s, délai de 4 s.
  - **Ne bloque jamais à tort** : route absente, erreur ou réponse illisible donnent `unknown`, et la fiche reste comme avant ; c'est la barrière de paiement du serveur qui décide.
  - Ne dit jamais « disponible » de son propre chef.
- **Contrôleur de la fiche** : quand le produit n'est pas payable, toutes les actions d'achat passent par le même chemin qu'une rupture (stock vu à 0), avec l'étiquette **« Momentanément indisponible »**.
- **`lib/commerce/checkout-error.ts`** : une seule lecture des refus de paiement (indisponible, rupture, destination, minimum, paiement indisponible, introuvable). Elle indique si réessayer peut aboutir ; un code serveur n'est plus jamais affiché brut.
- **Paiement « blind »** : message traduit à la place du code brut. **Boutique revendeur** : message exact.
- **`lib/commerce/buyer-order-situation.ts`** et **`OrderSituationNotice`**, sur la page de commande de l'acheteur :
  - une commande payée sans suivi depuis 4 jours ou plus est expliquée : ce qui se passe, rien à faire, lien vers le support ;
  - avec le champ proposé `attention` (C2), le message devient exact : « Nous vérifions votre commande avec le fournisseur », « Remboursement en cours » ;
  - textes en 8 langues, couleurs de marque, `role="status"`.
- **Traduction** : « Adding… » et « Redirecting… » étaient en anglais en dur sur les boutons de la fiche ; ils sont désormais traduits (8 langues).

**Tests** : `commerce-continuity.test.ts`, 11 tests. Suite complète : 5 295 réussis ; les 3 échecs sont les tests du moteur Prisma réel, indisponible dans le bac à sable, identiques à `main`. Aucune nouvelle erreur de typage ; `check:client-prisma` OK.

## 3. Défauts réels relevés hors du sujet AutoDS (sans refaire les audits précédents)

| # | Défaut | Gravité | Statut |
|---|---|---|---|
| F1 | Paiement « blind » entièrement en anglais en dur (« Valid email required », « Missing payment session… ») | Moyenne | Signalé (seuls les refus du serveur sont corrigés ici) |
| F2 | Boutique revendeur : toasts d'achat en français seulement | Moyenne (les boutiques vendent aussi hors de France) | Signalé |
| F3 | `CheckoutButton` (Medusa) : « Redirecting… » et messages Stripe bruts en anglais | Faible (composant peu utilisé) | Signalé |
| F4 | Commande payée : l'acheteur n'a **aucune** information sur un retard, quelle qu'en soit la cause | Haute | Corrigé partiellement (§2) |

Performance et Core Web Vitals : couverts par #52, #56, #62 et #69, avec mesures. Rien de nouveau n'a été mesuré dans ce lot.

## 4. Contrats proposés aux autres sessions (aucune modification de leurs branches)

**À la session propriétaire de #35 (A)**
- **A1, mobile du panier** (une ligne) : `MobileCartCheckoutBar disabled={… || hasUnavailableLine}`, plus une étiquette « Retirez l'article indisponible ». Sans cela, le bouton mobile ne fait rien.
- **A2, achat rapide** : `startFastCheckout` devrait renvoyer le **code** (`PRODUCT_TEMPORARILY_UNAVAILABLE`) plutôt que le texte français du serveur. L'interface le traduit avec `checkoutRefusalKind`.

**C1 — A et D : la disponibilité dans le catalogue**
- Un prédicat serveur `purchasableListingWhere(env)` (Prisma), dérivé de la même politique que `lineDeliverability`, pour exclure ou marquer les annonces non payables dans les listes : catalogue, recherche, agent, rails.
- Dans les listes, l'appel par fiche de l'avis ne passe pas à l'échelle : il faut un prédicat SQL.

**C2 — A et B : un état de commande lisible par l'acheteur**
- Ajouter à la réponse de `/api/account/orders/:id` un champ `attention: null | "supplier_check" | "refund_in_progress"`, calculé par la machine d'états de A.
- `supplier_check` couvre : réservation d'achat `uncertain` ou `claimed` depuis plus de N minutes, `autodsStatus` à `UNCERTAIN`, `MANUAL_REQUIRED`, canal fermé avec commande payée non soumise.
- Ne jamais exposer le canal, le fournisseur ou les montants internes.
- Le frontend est **déjà prêt** : le champ est optionnel et lu dès qu'il existe.

**C3 — D : côté vendeur et revendeur**
- Pour chaque fiche, un état `sellable | channel_closed | unknown`, avec la raison en code (jamais de secret).
- Il permettrait d'afficher sur le tableau de bord « Cette fiche n'est plus vendable pour le moment — canal fournisseur fermé » et d'éviter de promouvoir un produit invendable.

## 5. Décisions qui reviennent au fondateur
1. **Pendant la fermeture du canal, faut-il retirer les produits AutoDS des listes ?**
   - Recommandation : les **retirer des listes de découverte** (accueil, catalogue, recherche, agent) et **garder la fiche accessible** (liens directs, référencement) avec « Momentanément indisponible ».
   - La fiche le fait déjà sur cette branche.
2. **Le texte de la commande en attente** : promettre ou non un délai (« sous 48 h ») et l'issue (« sinon remboursement intégral »).
   - Aujourd'hui, le texte ne promet ni délai ni remboursement : ce sont des règles métier (A).
3. Le seuil d'affichage « commande non partie » (4 jours, proposé) : c'est un réglage d'affichage, pas une règle métier.

## 6. Innovations proposées (valeur attendue)

| Innovation | Valeur | État |
|---|---|---|
| **Promesse de livraison honnête** sur la fiche : « Expédié sous X jours, livré entre le … et le … » calculé à partir des délais réels constatés par fournisseur, et non déclarés | Conversion et confiance ; moins de litiges | Conception ; demande les dates d'envoi et de livraison historiques (A, D) |
| **Indice de fiabilité de livraison** par vendeur (part de commandes expédiées dans les délais, sur au moins N commandes) | Confiance ; il oriente les revendeurs vers les bons fournisseurs | Rejoint le copilote de #24 ; l'affichage acheteur est à décider |
| **Page de commande explicative** (fait, §2) étendue aux notifications push et e-mail sur les mêmes situations | Moins de messages au support, moins de litiges | Le message est prêt ; reste le canal d'envoi |
| **Revendeur : gain réel par vente** (déjà calculé pour le fournisseur dans `supplier-earning-preview`) affiché pour le revendeur, frais compris | Meilleures décisions de sélection | Conception ; dépend des règles de A |
| **Abandon de panier respectueux** : sous consentement, rappel quand **un article du panier redevient disponible** ou baisse de prix (pas de relance agressive) | Conversion | Rejoint l'épine d'événements S2+ (consentement) |
| **Rôle adaptatif** : la même fiche montre au revendeur sa marge et sa fiabilité, à l'acheteur la promesse de livraison | Réduit le passage d'un tableau de bord à l'autre | Conception |

**À 3, 5 et 10 ans** :
- les agents d'achat compareront d'abord la **fiabilité réelle** (délais tenus, retours) : Affisell doit l'exposer en données vérifiables ;
- la transparence des situations d'attente deviendra une exigence réglementaire et un critère de choix.
