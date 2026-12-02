# Fiche de preuve — méthode, limites, provenance, cadre juridique et protocoles E0–E3

Session C (Design Vision & Innovation Lab), 02/12/2026. Ce document accompagne le prototype isolé (`prototypes/proof-panel/`).

**Statut**
- Concept et prototype sur **données simulées** uniquement.
- Aucune mesure réelle, aucun test utilisateur, aucune intégration au produit.
- Les seuils sont des **propositions expérimentales**.
- Les points juridiques sont des **lectures sourcées à faire valider par un juriste**, pas des avis.

---

## 1. Ce que le prototype calcule (et seulement cela)

| Brique | Fonction (`proof-stats.mjs`) | Test |
|---|---|---|
| Courbe de survie avec censure à droite | `kaplanMeier`, `kmQuantile` | exemple de manuel, égalité avec la fonction de répartition empirique sans censure |
| Intervalle des bornes de la fourchette | `bootstrapKmQuantileCI` (bootstrap percentile, 400 tirages, graine fixe) | reproductibilité |
| Règle d'affichage de la fourchette | `deliveryWindow`, `DELIVERY_RULE` | régulier → affiché ; petit échantillon → refusé ; queue inconnue → dit |
| Taux (ponctualité, retours) | `rateEstimate` (postérieure bêta, borne basse à 90 %), `wilson` | 3/3 n'affiche jamais « 100 % » ; valeurs connues de Wilson |
| Calibration | `calibration` (test binomial exact, et seuils fixes 75/65 en comparaison) | détection d'un changement de transporteur |
| Déclaration et mesure | `declaredVsMeasured` | contradiction affichée, sans arbitrage |
| Provenance | `provenanceLevel` | chaque sceau liste ce qu'il **ne prouve pas** |

**Reproductibilité**
- `npx vitest run prototypes/proof-panel` : 23 tests.
- `node prototypes/proof-panel/build.mjs` génère la page autonome, qui est aussi publiée comme artefact privé.

---

## 2. Revue de la méthode statistique : hypothèses, biais, limites

### 2.1 Kaplan-Meier pour les délais de livraison
- **Pourquoi** : une commande encore en route est une information (« au moins N jours »). L'ignorer biaise la mesure vers les délais courts ; le test « ignoring parcels still in transit would bias the delay SHORT » le montre.
- **Hypothèse clé : censure non informative.** Une commande censurée doit avoir le même avenir que les autres. **Elle est violée** dans trois cas :
  - un colis perdu ;
  - une annulation tardive par le vendeur ;
  - une commande remboursée parce qu'elle tardait.

  Ces cas sont **plus lents** que la moyenne. Les traiter comme des censures ordinaires sous-estime la queue.
  - **Choix du prototype** : ils restent dans le groupe à risque jusqu'à la fin de l'observation (censurés au plus tard possible). La conséquence est volontairement prudente : avec beaucoup de pertes, le quantile 90 % devient **non estimable**, et le panneau dit « délai long non mesurable » au lieu d'inventer.
  - **Alternative à évaluer avec A** : un modèle à risques concurrents (livré, perdu, annulé), où la fourchette porterait explicitement sur « les commandes qui arrivent ». Le texte affiché devrait alors annoncer aussi la part de colis qui n'arrivent pas.
- **Autres limites** :
  - le quantile 90 % est instable quand peu d'observations dépassent la borne : c'est la règle « au plus 5 % de tirages bootstrap sans quantile » ;
  - le bootstrap percentile **sous-couvre** à petit échantillon : la règle des 2 jours est un garde-fou de lisibilité, pas une garantie de couverture ;
  - les délais sont **groupés par jour** (de nombreux ex æquo), donc les quantiles sont discrets ;
  - les cohortes changent : saisons, pics de fin d'année, grèves.
- **Données nécessaires (A)** : dates de paiement et de livraison confirmée par le transporteur, issues de la machine d'états. Les dates saisies à la main ou les statuts « livré » sans preuve transporteur doivent être exclus ou marqués.

### 2.2 Règle de précision (au lieu de 20 commandes)
- Fourchette affichée si l'intervalle de confiance à 90 % de **chaque** borne fait au plus 2 jours, et si la queue est estimable.
- Le prototype montre qu'un échantillon de 15 commandes régulières peut passer, et qu'un échantillon de 60 commandes très dispersées est refusé. Le nombre ne décide pas ; la précision, si.
- **Statut** : « 2 jours » est un **choix de lisibilité** (une fourchette de ±2 j reste utile pour décider). Il n'est pas démontré : il est à confronter à E0 (compréhension) et à la couverture réelle.

### 2.3 Taux et intervalles crédibles
- Postérieure bêta, avec un a priori de catégorie d'un poids équivalent à **4 commandes**. On affiche la **borne basse à 90 %**, et rien si la demi-largeur dépasse 5 points.
- **Limites** :
  - le résultat dépend de l'a priori ; le choix de la catégorie et de son poids doit être documenté et versionné ;
  - avec un a priori estimé sur les mêmes données (bayésien empirique), l'incertitude est légèrement sous-estimée ;
  - « à l'heure » se mesure par rapport au délai **déclaré par le vendeur**, qui peut changer : il faut historiser la déclaration en vigueur à chaque commande (D).
- **Formulation** : « au moins 93 % à l'heure » est la borne d'un intervalle crédible, pas une garantie. Le panneau précise « mesuré, non garanti ».

### 2.4 Récence et ruptures
- La pondération par récence (demi-vie de 30 jours) et la détection de rupture (CUSUM) sont **décrites mais pas implémentées** dans le prototype. Leurs paramètres doivent être réglés sur des données réelles, en rejouant des ruptures connues (changement de transporteur). Sans ces données, toute valeur serait arbitraire.

### 2.5 Les seuils de calibration 75 % et 65 % : expérimentaux
- La fourchette visée contient 80 % des livraisons. La **couverture observée** fluctue mécaniquement : sur n livraisons, l'écart-type vaut √(0,8 × 0,2 / n), soit 4 points pour n = 100 et 12,6 points pour n = 10.
- **Les seuils fixes ne tiennent pas compte de n** :
  - sur 10 livraisons, 7 dans la fourchette (70 %) déclenche « avertissement », alors que c'est parfaitement compatible avec 80 % (test du prototype) ;
  - sur 1 000 livraisons, 76 % passe alors que c'est un vrai défaut.
- **Proposition** :
  - remplacer les seuils fixes par un **test binomial unilatéral** (H0 : couverture = 80 % ; alerte si p < 0,01) ;
  - suspendre si l'alerte persiste deux périodes consécutives, ou si la borne haute de l'intervalle de Wilson de la couverture passe sous 70 %.
  - Les seuils 75/65 restent affichés dans le prototype à titre de comparaison.
- **Statut** : proposition. La fréquence des fausses alertes se mesurera sur données historiques rejouées (A).

---

## 3. Provenance des médias : trois choses différentes

| Ce qu'on a | Ce que cela prouve | Ce que cela ne prouve PAS |
|---|---|---|
| **Manifeste signé par Affisell** (empreinte du fichier, identité du compte qui a déposé, date, signature d'Affisell ; clé gérée par B) | Que le fichier publié est celui qui a été déposé, par ce compte, à cette date, sans modification depuis | Qui a **pris** la photo ; que la scène est authentique ; que l'objet est celui expédié |
| **Content Credentials C2PA valides** | Qu'un **signataire** (appareil, logiciel ou éditeur) atteste une création et des retouches, et que le fichier n'a pas été modifié depuis sa signature | Que l'affirmation du signataire est vraie ; que la scène est représentative. Le standard ne juge pas l'authenticité ; et un fichier **sans** C2PA n'est pas suspect pour autant, car les métadonnées sont souvent retirées |
| **Origine réelle du média** (qui l'a pris, quand, de quel objet) | Rien de technique ne la prouve seul. Au mieux un faisceau : C2PA d'un appareil + dépôt depuis le compte du fournisseur + empreinte unique (pas déjà publiée ailleurs) + cohérence avec le produit reçu (avis avec photo d'un acheteur) | — |

Règles d'affichage (prototype, `provenanceLevel`) :
- aucun sceau ne dit « réel », « authentique » ou « garanti » (testé) ;
- chaque sceau ouvre « ce que cela prouve / ce que cela ne prouve pas » ;
- une image déjà publiée par un autre vendeur est **signalée**, jamais scellée ;
- une photo d'acheteur exige une commande livrée **et** un consentement enregistré.

Sources sur C2PA :
- C2PA Technical Working Group, *Content Credentials Explained* (sept. 2025) ;
- *Verifying Provenance of Digital Media: Why the C2PA Specifications Fall Short* (arXiv 2604.24890), selon lequel le standard n'a pas été conçu pour déterminer l'authenticité ;
- Magnet Forensics, sur le retrait facile des métadonnées.

---

## 4. Cadre juridique : vérifié sur sources, à faire valider

| Sujet | Règle (source vérifiée le 02/12/2026) | Conséquence pour la fiche |
|---|---|---|
| **Prix barré, annonce de réduction** | Toute annonce de réduction indique le **prix le plus bas pratiqué au cours des 30 jours précédant la réduction**, à l'égard de tous les consommateurs (C. consom. art. L112-1-1, ordonnance 2021-1734, directive « Omnibus » 2019/2161 ; DGCCRF). La CJUE (arrêt *Aldi Süd*, sept. 2024) précise que la réduction se **calcule** sur ce prix. Pour une réduction de plus de 30 jours ou des réductions successives, la référence reste celle d'avant la première réduction | **Correction** : la v2 du concept disait à tort « pratiqué ≥ 30 jours sur les 90 derniers ». La règle est le **prix le plus bas des 30 jours précédents**. L'historique de prix doit pouvoir le restituer. À vérifier par un juriste : la part de responsabilité d'Affisell, qui affiche le prix fixé par le revendeur |
| **Avis en ligne** | Indiquer près des avis s'il existe une procédure de contrôle et comment (C. consom. L111-7-2, D111-17). Affirmer que des avis viennent d'acheteurs **sans avoir pris les mesures pour le vérifier** est une pratique commerciale trompeuse (L121-4, transposition d'Omnibus) | « Avis liés à un achat » n'est permis que si le lien à une commande livrée est **réellement** contrôlé (A), et le texte doit décrire ce contrôle. Sinon, le mot « vérifié » est interdit |
| **Classement et recommandations** | Les places de marché doivent informer sur les paramètres de classement (L111-7 ; règlement P2B 2019/1150 ; DSA) — *à revérifier article par article avant usage* | « Pourquoi ce produit vous est montré » va dans le bon sens ; le texte exact doit être validé |
| **Garanties légales** | Garantie légale de conformité et rétractation : obligations du **vendeur** professionnel | « Garanti par Affisell » ne s'applique qu'à ce qu'Affisell garantit **contractuellement** lui-même (A et juridique). Ne jamais présenter une garantie légale du vendeur comme une garantie d'Affisell |

### Formulations : permises, interdites, à valider

| Interdit (trompeur ou non démontrable) | Permis (si la condition est remplie) |
|---|---|
| « Livraison garantie en 5 jours » sans engagement contractuel | « Livré entre le 12 et le 16 déc. pour 8 commandes sur 10 · mesuré, non garanti » |
| « 100 % fiable », « vendeur certifié » | « au moins 93 % à l'heure · 412 commandes · 90 jours » (borne basse) |
| « Avis vérifiés » sans procédure réelle décrite | « Avis liés à une commande livrée » + description du contrôle |
| « Photo authentique », « vraie photo » | « Déposée par le fournisseur », « Historique certifié (C2PA) », « Photo d'une cliente, avec son accord » |
| Prix barré sur le dernier prix affiché | Prix barré = prix le plus bas des 30 jours précédents |
| Compte à rebours ou « plus que 2 en stock » non vrais | Rien d'urgent sans donnée vraie |
| « Garanti par Affisell » pour une obligation du vendeur | « Garanti par Affisell » seulement pour un engagement d'Affisell (A) |

---

## 5. Protocoles E0 à E3 (finalisés, non lancés)

**Pour toutes les expériences**
- plan d'analyse préenregistré : mesure principale, effet minimal, durée, règle d'arrêt ;
- consentement analytique (épine d'événements S2, **pas encore branchée**) ;
- contrôle de l'équilibre des groupes (χ², p < 0,001 → analyse invalidée) ;
- au moins 14 jours complets ;
- aucun recrutement payant ni donnée personnelle sans autorisation du fondateur.

**Garde-fous communs**, chacun avec un seuil d'arrêt :

| Garde-fou | Règle |
|---|---|
| Retours à 30 j | non-infériorité, marge +0,5 point |
| Litiges | non-infériorité, marge +0,2 point |
| Annulations | non-infériorité, marge +0,5 point |
| Performance de la fiche | LCP et INP au 75e percentile, ±5 % |
| Accessibilité | 0 nouvelle violation axe-core « serious » ou « critical » ; tâche réussie au lecteur d'écran (VoiceOver, TalkBack) dans E0 |
| Calibration de la fourchette | test binomial, § 2.5 |

**Hypothèses de conversion** : **inconnues aujourd'hui**. Les tailles ci-dessous sont des ordres de grandeur, calculés pour un taux de base de 4 %, 8 % et 12 % (ajout au panier par session de fiche). Elles seront recalculées après la mesure en lecture seule des valeurs de base (décision du fondateur, avec A et B).

### E0 — Compréhension (maquette cliquable)
- **Population** : acheteurs, revendeurs et fournisseurs, recrutés sans frais (bêta-testeurs volontaires) sauf autorisation de dépense.
- **Phase qualitative** : 6 à 8 personnes par rôle, 5 tâches chronométrées, dont « que veut dire 12–16 déc. · mesuré ? » et « qui s'engage sur le retour ? ».
- **Phase quantitative** : test non modéré, 150 personnes par variante (A : fiche actuelle ; B : fiche de preuve).
- **Mesure principale** : bonne interprétation des trois niveaux d'engagement.
- **Critère** : au moins 80 % de bonnes réponses, avec une borne basse de Wilson à 95 % d'au moins 70 % (n = 150 donne environ ±6,5 points). Aucune baisse de la confiance déclarée (échelle de 1 à 7, différence non significative ou positive).
- **Arrêt** : 3 personnes sur 6 se trompent sur la même tâche → on reprend la conception avant la phase quantitative.

### E1 — Promesse de livraison seule (A/B)
- **Population** : sessions de fiche dont la fourchette est affichable (§ 2.2), randomisées par visiteur.
- **Mesure principale** : ajouts au panier par session de fiche.
- **Taille par groupe** (α = 0,05 bilatéral, puissance 80 %, `n ≈ 15,7·p(1−p)/δ²`) :

| Taux de base | +5 % relatif | +10 % relatif |
|---|---|---|
| 4 % | ≈ 150 000 | ≈ 38 000 |
| 8 % | ≈ 72 000 | ≈ 18 000 |
| 12 % | ≈ 46 000 | ≈ 11 500 |

- **Arrêt séquentiel** : analyses intermédiaires hebdomadaires avec des bornes de type O'Brien-Fleming (ou un test à validité permanente). Arrêt pour nuisance si un garde-fou franchit son seuil.
- **Si le trafic ne suffit pas en 6 semaines** : CUPED, puis effet visé à 10 %. Sinon, abandon de l'A/B au profit d'une analyse avant/après documentée comme **faible preuve**.

### E2 — Fiche de preuve complète (A/B)
- **Mesure principale** : conversion fiche → paiement réussi.
- **Critère commercial** : marge nette incrémentale pour 1 000 sessions (A fournit la marge), avec son intervalle.
- **Décision** : gain significatif **et** tous les garde-fous en non-infériorité. Un gain de conversion qui augmente les retours est un **échec**.

### E3 — Face « Revendre » (revendeurs)
- **Effectifs probablement trop faibles pour un A/B** : déploiement par vagues (*stepped-wedge*), 4 vagues de revendeurs pilotes volontaires tirées au hasard, une vague toutes les 2 semaines.
- **Mesure principale** : gain net par revendeur actif à 30 jours, avec le gain d'avant comme covariable.
- **Analyse** : modèle mixte avec effet revendeur aléatoire et effet de période fixe, pour neutraliser la saison.
- **Critère** : l'intervalle à 90 % de l'effet exclut 0, et moins de 15 % des actions du copilote sont annulées.
- **Arrêt** : hausse des retours sur les produits ajoutés depuis la face « Revendre » (non-infériorité, +1 point).

---

## 6. Coordination A, B, D et recouvrements à arbitrer

| Sujet | C (expérience) | A | B | D |
|---|---|---|---|---|
| Fiche de preuve | Grammaire à 3 niveaux, panneau, textes, accessibilité | Dates fiables, avis liés à une commande, gain net, règles de garantie | Calcul en lecture seule, cache, signature | Délais déclarés historisés, agrégats fournisseurs |
| Fiabilité fournisseur | Présentation : borne basse, échantillon, jamais une garantie | — | — | **Producteur des données** (D-I1, registre de fiabilité mesurée) |
| Agent d'achat sous mandat | Expérience, écran d'autorisation, permissions visibles, révocation | Règles d'argent : mandats, plafonds (A-#9, **2031–2035**) | Jetons de capacité bornés (B-#7, **2028–2030**) | Capacités et disponibilité fournisseurs |
| Promesses tarifées | Offre et affichage | Paiement et dédommagement, assurance (A : « assurance paramétrique », horizon 10 ans) | Interfaces, anti-fraude | Coûts et capacités logistiques |
| Attestations lisibles par agents | Format lisible, preuves affichées | — | Signature, preuves horodatées (B-#10) | Offres pour agents (D-I8, 2028–2030) |

**Recouvrements détectés** (gouvernance) :
- **Registre de preuves (C, pari 1), registre de fiabilité (D-I1), preuves signées (B-#10) et offres pour agents (D-I8).** Il y a un risque de **quatre registres**. Proposition :
  - un seul contrat, « Attestation de mesure v0 » ;
  - D produit la donnée, B signe et archive, A fournit les dates, C définit la grammaire et l'affichage.
- **Agent sous mandat.** La feuille de route de C plaçait « achat plafonné » en 2030, mais A place le protocole financier des agents en **2031–2035** (H/R).
  - **Alignement** : C limite 2027–2030 à la surveillance, la proposition et l'écran d'autorisation ; l'exécution de l'achat suit l'horizon de A.
  - La feuille de route C est corrigée en conséquence.
- **Promesses tarifées.** C plaçait un pilote réel en 2030 ; A les relie à l'assurance paramétrique, horizon 10 ans, avec un cadre réglementaire à vérifier. **Alignement** : C conçoit l'offre et la simulation ; un pilote réel dépend de A et du juridique, sans date ferme.

---

## 7. Les cinq paris : rubriques complètes

Le détail (problème, innovation, valeur, différenciation, faisabilité, dépendances, risques, expérimentation, horizon) est dans la feuille de route Docs. La **mesure** de chaque pari :

| Pari | Mesure principale | Seuil de passage à l'étape suivante |
|---|---|---|
| 1. Registre de preuves | Couverture calibrée des fourchettes ; contestations par fournisseur | ≥ 80 % de couverture ; ≤ 1 contestation par trimestre et par fournisseur |
| 2. Agent sous mandat | Part des alertes « surveiller pour moi » suivies d'un achat ; alertes hors mandat | ≥ 25 % converties ; ≤ 5 % hors mandat |
| 3. Portefeuilles | Gain net par revendeur actif à 60 j (déploiement par vagues) | IC à 90 % de l'effet > 0 ; < 15 % d'actions annulées |
| 4. Média vers achat | Recherches par capture suivies d'un achat ; affirmations « c'est lui » fausses | < 1 % d'affirmations fausses (contrôle manuel) |
| 5. Promesses tarifées | Écart entre coût prévu et coût simulé | < 15 % sur 3 mois de simulation |

---

## 8. Ce qui reste hypothétique
- Toutes les valeurs du prototype et des maquettes (simulées).
- L'effet de la fiche de preuve sur la conversion : **aucune mesure**.
- La règle des 2 jours, le poids de l'a priori, la demi-vie et le seuil de calibration : choix à éprouver.
- Les lectures juridiques : à valider par un juriste.
