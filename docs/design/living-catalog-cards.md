# Living catalog cards — vidéo intelligente dans les cartes du catalogue (Session C)

## Ce que ça fait
Une carte de catalogue qui possède une vidéo jouable montre un **aperçu muet en boucle** à la place de la photo, uniquement quand le visiteur s'y intéresse :

- **bureau** : survol ou focus clavier, après 220 ms d'intention ; retour à la photo dès la sortie ;
- **tactile** : la carte sur laquelle le visiteur s'arrête (≥ 70 % visible, centre dans la bande médiane de l'écran, défilement stabilisé 450 ms) ; aperçu limité à **5 s** (WCAG 2.2.2), puis retour à la photo, sans relance tant que la carte n'a pas quitté l'écran ;
- **une seule vidéo active sur toute la page**, quel que soit l'appareil.

Une puce « Vidéo » / « **Vidéo IA** » est affichée dans la zone d'information de la carte (règle existante : rien d'écrit sur la photo). Une vidéo générée par IA est **toujours** signalée, avec une infobulle « illustration, pas une prise de vue réelle ».

## Garanties (vérifiées par tests)
| Garantie | Preuve |
|---|---|
| 0 octet de vidéo avant l'intention : aucune balise `<video>` dans le HTML serveur | `lib/__tests__/catalog-card-video.test.ts` (rendu serveur) + banc navigateur |
| CLS = 0 (calque absolu dans la boîte média à ratio fixe, fondu sur `playing` uniquement) | banc navigateur |
| La photo reste l'élément LCP et la solution de repli (erreur vidéo → photo, sans nouvel essai) | code + banc |
| Désactivé : `prefers-reduced-motion`, `prefers-reduced-data`, Save-Data, 2G ; pause quand l'onglet est masqué | tests purs + banc (mouvement réduit) |
| URL : https uniquement, sans identifiants, fichier média direct (.mp4/.webm/.m4v/.mov) ou Vercel Blob — un lien YouTube/TikTok saisi dans les SKU est ignoré | 16 cas testés |
| Aucune nouvelle dépendance, aucune migration, aucune nouvelle colonne | diff |

## Sources de vidéo (jamais confondues)
1. `supplier` — `ProductVariant.videoUrl` (vidéo attachée par le fournisseur à un SKU), au plus 3 lignes SKU *ayant* une vidéo, URL seule.
2. `ai_generated` — `Product.videoAdUrl` quand `videoAdStatus = "ready"` (écrit uniquement par les flux Veo / Meta AI, après que le fournisseur l'a placée dans la galerie).

## Interrupteur `CATALOG_CARD_VIDEO_MODE`
Lu côté serveur au moment où une fiche est sérialisée. **Sur Vercel, une variable est figée au déploiement** : changer sa valeur demande un redéploiement (sans modification de code), puis les caches du catalogue expirent (jusqu'à environ 4 min).

- `off` — aucune vidéo dans les cartes ;
- `supplier` — **par défaut** — vidéos fournisseur uniquement ;
- `all` — vidéos fournisseur, puis la vidéo IA (étiquetée). **Décision du fondateur.**

Toute autre valeur revient au défaut : une faute de frappe n'active jamais les vidéos IA.

## Fichiers
- `lib/catalog-card-video.ts` — résolution pure de la source, règle d'URL, interrupteur.
- `lib/catalog-card-video-coordinator.ts` — choix de la carte (tactile), préférences, magasin « une à la fois ».
- `components/product/catalog-card-video-preview.tsx` — aperçu + puce.
- `components/product/ProductCard.tsx` — branchement (2 insertions).
- `lib/marketplace-listings-query.ts` — sélection (`videoAdUrl`, `videoAdStatus`, `productVariants` filtrés) + `previewVideo` sérialisé.

## Coût serveur
Une sous-requête Prisma groupée de plus par page de catalogue (`ProductVariant` filtré sur `videoUrl IS NOT NULL`, `take 3`) et deux colonnes scalaires. La page d'accueil reste servie par le cache « last-good » existant.

## Hors périmètre de cette PR (constats)
- **Fiche produit** : la vidéo IA (`videoAdUrl`) y est déjà montrée **sans mention IA** (`app/marketplace/[id]`). Non modifié ici, car le fichier est en cours de modification dans la PR #16. À corriger juste après la fusion de #16 (même puce et même infobulle).
