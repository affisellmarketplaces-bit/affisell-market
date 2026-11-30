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

## Galerie vivante — photos réelles (PR empilée sur la vidéo)
La plupart des fiches n'ont pas de vidéo, mais plusieurs **photos réelles**. À l'intention (mêmes règles, même magasin « une seule animation par page »), la carte fait défiler les autres photos du vendeur (au plus 3, dans l'ordre de sa galerie), puis revient à la couverture.
- Rien n'est généré ni retouché : aucune mention à afficher.
- 0 photo supplémentaire téléchargée avant l'intention ; seule une photo réellement décodée s'affiche ; les URL cassées sont sautées.
- Indicateur à segments en bas de la photo, couleur `--brand` : un élément graphique, jamais du texte sur la photo.
- Une seule animation par carte : la vidéo sur un réseau qui la supporte (4g ou inconnu, sans Save-Data), sinon les photos réelles — aussi en repli si la vidéo échoue ou ne montre rien en 3 s (la carte reçoit donc les deux listes).
- Interrupteur `CATALOG_CARD_PHOTO_GLIMPSE` = `on` (défaut) | `off` (voir « Interrupteurs — fonctionnement réel »).
- Fichiers : `lib/catalog-card-glimpse.ts` ; `components/product/catalog-card-living-preview.tsx` (choix du média), `catalog-card-photo-glimpse.tsx` (calque photos), `catalog-card-video-preview.tsx` (calque vidéo et puce) ; activation partagée : `components/product/card-preview-activation.tsx`.

## Interrupteurs — fonctionnement réel
| Variable | Valeurs | Défaut | Effet |
|---|---|---|---|
| `CATALOG_CARD_VIDEO_MODE` | `off` · `supplier` · `all` | `supplier` | Quelles vidéos le serveur joint à chaque carte : aucune ; celles des SKU fournisseur ; celles-ci puis la pub IA prête (puce « Vidéo IA »). Toute autre valeur = défaut. |
| `CATALOG_CARD_PHOTO_GLIMPSE` | `on` · `off` | `on` | Joint (ou non) jusqu'à 3 autres photos réelles. Seul `off` exact coupe. |

- **Côté serveur uniquement** : lues dans `process.env` au moment où une fiche est sérialisée pour le catalogue (`lib/marketplace-listings-query.ts`). Le navigateur ne voit jamais la variable, seulement le résultat (`previewVideo`, `previewPhotos`).
- **Sur Vercel, une variable est figée au déploiement** : changer sa valeur demande un **redéploiement** (bouton « Redeploy », sans modification de code). Elle se règle séparément pour Production et Preview.
- **Délai après le redéploiement** : API catalogue `s-maxage=60` + `stale-while-revalidate=180` (jusqu'à environ 4 min) ; liste de l'accueil en cache 60 s (et jusqu'à 15 min de version précédente seulement en cas de panne de la base).
- **Couper en urgence** : `off` puis redéploiement. Les cartes redeviennent des photos fixes, sans aucune autre conséquence (aucune donnée écrite, aucune migration).
- **Règles côté navigateur, indépendantes des variables** : mouvement réduit, données réduites, Save-Data et 2G coupent tout aperçu ; un réseau de classe 3G écarte la vidéo au profit des photos.

## Mesures réalistes (01/12/2026, banc Chrome, médias de taille réelle)
Médias : vidéo 4,6 Mo (1080×1920, 8 s, comparable à une sortie Veo), photos de 315 Ko (1000 px). Grille de 24 cartes (4 vidéos, 12 galeries, 8 photos seules). Réseaux simulés par CDP : « 4G lente » 1,6 Mb/s et 150 ms, « 4G rapide » 9 Mb/s et 60 ms. Processeur ralenti 4× pour le défilement. Script : banc hors dépôt (`run-real.mjs`), résultats JSON joints à la PR.

| Scénario | Résultat |
|---|---|
| Chargement de la page | 0 requête d'aperçu, 0 octet |
| Balayage rapide de 8 cartes à la souris | 0 octet (délai d'intention) |
| Défilement continu, mobile, processeur ralenti 4× | 0 activation, 0 octet, blocage 0 ms (identique à la référence sans aperçu), CLS 0 |
| Survol vidéo puis sortie (4G rapide) | téléchargement **interrompu** à la sortie : 2 054 Ko figés (avant correction, le transfert continuait jusqu'à 4,5 Mo) |
| Mobile, page chargée, 4G rapide | 1ʳᵉ image vidéo **0,98 s** ; 1ʳᵉ photo de galerie **0,83 s** |
| Mobile, page chargée, 4G lente | galerie : 1ʳᵉ photo 2,4 s ; vidéo : réseau classé lent → vidéo écartée, puis abandon (0 Ko) |
| Page fraîche (les photos de couverture saturent la liaison) | vidéo abandonnée après 3 s (≈ 0 Ko) ; la voisine prend le relais |
| Accessibilité (axe-core, WCAG 2.0 A/AA à 2.2 AA) | 0 violation dans les cartes, au repos et pendant un aperçu. Nom accessible court (« Vidéo IA » + titre) |

Corrections issues de ces mesures :
- abandon effectif du téléchargement à l'arrêt (vidéo et photos) ;
- pas d'aperçu tactile avant un premier défilement ;
- délai de démarrage de 3 s ;
- priorité vidéo à égalité dans une rangée ;
- photos chargées une par une ;
- repli sur les photos ;
- la place est cédée tout de suite à la voisine quand une carte n'a rien à montrer ;
- jamais d'enchaînement de cartes après un aperçu réussi ;
- texte masqué de la puce retiré.

Limites restantes, qui ne se règlent pas côté interface :
- **Poids des vidéos source.** Un aperçu de 5 s télécharge la vidéo entière (4,5 Mo), car Chrome met en tampon tout ce qu'il peut. Il faudrait une **déclinaison d'aperçu** (≈ 3 s, 480p, environ 300 Ko) produite à l'import ou à la génération. Cela touche le stockage et le traitement des médias : décision du fondateur.
- **Photos de couverture servies en taille d'origine** (315 Ko testés pour une carte d'environ 180 px). Elles retardent les aperçus sur une page fraîche, et probablement le LCP mobile (5,0 à 5,4 s mesurés par Lighthouse sur toutes les PR). Un redimensionnement (miniature d'environ 400 px) relève de l'infrastructure d'images et peut avoir un coût : décision du fondateur.

## Fusion (#47 puis #48)
Le dépôt fusionne par **commit de fusion** et ne supprime pas les branches après fusion.
- Simulation sur `main` = `4e6dfdf12` : #47 puis #48 en commits de fusion → **aucun conflit**.
- **Ne pas fusionner #47 en « squash »** : #48 entrerait alors en conflit sur 5 fichiers.
- Après la fusion de #47, la base de #48 doit être changée de `design/session-c-living-catalog-cards` vers `main` (GitHub ne le fait pas automatiquement ici).
- Aucun conflit avec les 18 autres PR ouvertes ; #1, #4, #6, #7 et #10 à #12 sont déjà en conflit avec `main`, indépendamment de ces PR.

## Hors périmètre de cette PR (constats)
- **Fiche produit** : la vidéo IA (`videoAdUrl`) y est déjà montrée **sans mention IA** (`app/marketplace/[id]`). Non modifié ici, car le fichier est en cours de modification dans la PR #16. À corriger juste après la fusion de #16 (même puce et même infobulle).
