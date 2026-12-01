# Mesure des cartes vivantes — conception (01/12/2026)

**Statut : conception seulement.** Aucun code de collecte n'est ajouté. L'activation suppose les étapes S2+ de l'event spine (`lib/events/*`) : endpoint d'ingestion et émetteurs, aujourd'hui non branchés. Elle demande la validation du fondateur, sur l'architecture et sur la conformité.

## 1. Questions auxquelles la mesure doit répondre (et seulement celles-là)
1. Les cartes qui **peuvent** s'animer sont-elles davantage cliquées que les autres, à position et surface égales ?
2. Quand une carte **a réellement montré** un aperçu, le clic qui suit est-il plus fréquent ?
3. Quel média aide le plus : vidéo vendeur, vidéo IA (si `all`) ou vraies photos ?
4. Garde-fous : l'expérience ne dégrade ni la vitesse ni la consommation de données.

Les questions 1 à 3 se mesurent sur les événements comportementaux existants. La question 4 relève des mesures de performance (Lighthouse en CI, banc réaliste), pas du suivi des visiteurs.

## 2. Principe : enrichir 2 événements existants, n'en créer aucun
| Événement existant | Propriété ajoutée | Valeurs (liste fermée) | Signification |
|---|---|---|---|
| `product_impression` | `preview_offer` | `none` · `photos` · `video` · `video_ai` | Ce que la carte **pourrait** montrer. C'est une capacité de la fiche, pas un comportement. |
| `product_click` | `preview_shown` | `none` · `photos` · `video` · `video_ai` | Le média **réellement affiché** sur cette carte avant le clic (pendant la même visite de la page). |

Ce qui n'est **pas** ajouté :
- aucun événement « aperçu démarré » (il serait émis à chaque survol) ;
- aucune durée de visionnage ni de survol, aucune position du pointeur ;
- aucun identifiant nouveau, aucune URL de média, aucun texte libre.

Pourquoi c'est suffisant : le taux de clic des impressions `preview_offer ≠ none`, comparé à `none` à position et surface égales, répond à la question 1. La part des clics avec `preview_shown ≠ none` répond à la question 2. La ventilation par valeur répond à la question 3.

## 3. Conformité avec les règles de l'event spine (`AGENTS.md`, section « Event spine »)
- **Classe `behavioral`**, enregistrée **uniquement avec le consentement analytique** (inchangé). Sans consentement, rien n'est émis, et le fonctionnement des cartes ne change pas.
- **Propriétés en liste blanche** : deux clés de plus dans `lib/events/properties.ts`, chacune avec un validateur d'énumération (toute autre valeur est rejetée en bloc). Le test d'inventaire existant doit être mis à jour délibérément, ce qui garantit que l'ajout est revu.
- **Schéma navigateur strict** (`lib/events/schema.ts`) : deux champs d'énumération, rien d'autre.
- **Minimisation** : la valeur ne contient ni URL, ni durée, ni identifiant. Elle ne dépend que de la carte et de ce qu'elle a affiché.
- **Durée de conservation** : celle de l'event spine, sans régime particulier.

## 4. Option : groupe témoin (décision du fondateur)
Pour une mesure causale et pas seulement corrélationnelle (les fiches avec vidéo sont peut-être aussi les meilleures fiches), il faudrait un **groupe témoin**. Par exemple, 10 % des visiteurs consentants verraient les cartes fixes, avec une affectation déterministe calculée dans le navigateur à partir de l'`anonymousId` existant.
- Il faudrait une 3ᵉ propriété `preview_arm` = `on` | `holdout`. L'event spine refuse aujourd'hui toute clé d'expérience générique (`experiment_id`) : il faudrait donc une clé dédiée, revue au même titre.
- Coût : 10 % des visiteurs consentants privés de la fonctionnalité pendant la période de test.
- **Sans groupe témoin**, la mesure reste utile, mais il faut l'interpréter avec prudence et comparer à position, surface et catégorie égales.

## 5. Ce qui doit exister avant activation
1. Les étapes S2+ de l'event spine (ingestion, émetteurs `product_impression` / `product_click`), validées par le fondateur.
2. Ensuite seulement, côté Session C : 2 clés et 2 validateurs, la mise à jour du test d'inventaire, et l'émission de `preview_shown` depuis le moteur d'activation (un état « dernier média affiché » par carte, en mémoire et jamais persisté). Estimation : 4 à 6 h, tests compris.
3. La relecture de conformité (consentement, minimisation) avant tout déploiement.

## 6. Lecture des résultats (proposition)
- **Taux de clic** = clics / impressions, par `surface` × `preview_offer`, à positions comparables (1 à 8, 9 à 24).
- **Effet de l'aperçu affiché** = part des clics avec `preview_shown ≠ none`, rapportée à la part des impressions qui pouvaient s'animer.
- **Seuil de décision** : pas de conclusion sous environ 2 000 impressions par cellule ; intervalles de confiance publiés avec chaque chiffre.
