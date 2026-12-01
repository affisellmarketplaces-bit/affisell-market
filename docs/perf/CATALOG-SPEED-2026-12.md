# Vitesse du catalogue — décembre 2026 (Session C)

Complète `docs/PERF-HOME-2026-11.md` (session B, PR #16 et #19 : JavaScript critique, hero côté serveur, traductions par page). Rien ici ne touche à ce périmètre.

## 1. Baseline (CI Lighthouse, mobile, 375×667, 150 ms, 1,6 Mb/s, CPU ×4, médiane de 3)
Mesure faite sur `main` `4e6dfdf12` avec le nouveau diagnostic de ce lot :

| Constat | Valeur |
|---|---|
| Chunk JS le plus coûteux sur le thread principal | 2 371 ms (1 305 ms d'exécution) → traité par #19 (B) |
| HTML de la page (contenu React inclus) | 148 KiB transférés, 1 576 ms de traitement → traductions, #16 (B) |
| `/api/categories` au chargement, priorité **haute** | 50 KiB, sur **toutes** les pages publiques, y compris mobile → **corrigé ici** |
| Avatar Dona | 68 KiB, chargé en différé → hors périmètre (anciennes PR #6 et #7) |
| Photos produits | aucune : la CI mesure un catalogue factice (`LIGHTHOUSE_CI=1`) |

Lighthouse 12.1 ne peut pas nommer l'élément LCP avec le Chrome des runners (« RootCauses … frame_sequence ») : le diagnostic l'affiche au lieu de le masquer.

**Conséquence importante.** Le LCP de 5 s mesuré en CI vient du JavaScript et de l'hydratation (traités par B), pas des images. En production, avec de vraies photos, la grille ajoute un deuxième goulot que la CI ne voit pas : le poids des photos de couverture. C'est l'objet du banc ci-dessous.

## 2. Ce lot
1. **Diagnostic Lighthouse dans chaque PR** (`scripts/lib/lighthouse-diagnostics.mjs`) : élément et phases du LCP, requêtes les plus lourdes, scripts du thread principal, JS inutilisé, rendu bloquant, économies d'images ; chronologie des 40 premières requêtes dans le journal. Le résumé lit l'exécution médiane.
2. **Arbre des catégories à la demande** (`lib/categories-menu-prefetch.ts`) : jamais sur mobile (menu masqué sous `lg`), préchargé pendant un temps mort sur desktop (sauf Save-Data ou réseau lent), immédiatement au survol, au focus ou à l'ouverture.
3. **Déclinaisons de couverture par le CDN d'origine** (`lib/catalog-image-rendition.ts`), gratuites, à 640 px : AliExpress / Alibaba (`_640x640q75.jpg_.webp`), Shopify (`width=640`), Amazon (`._AC_SL640_`), Unsplash (`w=640&q=75&auto=format`). Les autres sources sont inchangées. Décision unique côté serveur, réutilisée telle quelle par la grille de l'accueil et le préchargement LCP : une seule URL, aucun double téléchargement. L'original reste le secours. Interrupteur `CATALOG_IMAGE_RENDITIONS` = `on` (défaut) | `off`, côté serveur (sur Vercel : changement de valeur + redéploiement).
4. **Défaut corrigé, présent aujourd'hui en production** : une image rendue côté serveur qui échoue **avant l'hydratation** perd son évènement `error`, et la carte gardait une image cassée sans repli. Au montage, une image déjà en échec reçoit désormais le repli (`ProductCard`, `CatalogCardImage`).

## 3. Banc images (local, reproductible)
Grille de 24 cartes, vraie `ProductCard` rendue côté serveur puis hydratée, préchargement LCP comme sur l'accueil. Mobile 375 px DPR 2, 4G lente (1,6 Mb/s, 150 ms), CPU ×4, 3 passes, médiane.

CDN d'AliExpress **émulé** en HTTPS local : original = vraie photo 1000 px JPEG q85 (73 à 122 KiB) ; déclinaison = 640 px WebP q75 produite par libvips (13 à 26 KiB, 4,4 à 5,4× plus léger). Pire cas inclus : une déclinaison sur quatre renvoie 404.

| | Originaux | Déclinaisons |
|---|---|---|
| LCP, cache froid | 12,20 s | **10,66 s** (−1,5 s) |
| Images au-dessus de la ligne de flottaison chargées, cache froid | 15,8 s | **12,4 s** (−3,4 s) |
| Poids des images (24 cartes) | 2 354 KiB | **786 KiB** (−67 %) |
| LCP, cache chaud | 356 ms | **176 ms** |
| Déclinaison refusée (404) | — | photo d'origine affichée |
| Image absente | image générique | image générique |

Les valeurs absolues sont gonflées par le CSS et le JS non optimisés du banc ; seuls les écarts sont significatifs. Résultats bruts : `docs/perf/catalog-images-bench-2026-12-01.json`.

## 4. Limites et validation à faire
- Conventions d'URL **documentées publiquement, mais non vérifiées sur le trafic réel** : les CDN ne sont pas joignables depuis l'environnement de Session C. À contrôler sur une Preview (réseau du navigateur : les URL `…_640x640q75.jpg_.webp` doivent répondre 200 en `image/webp`). En cas d'échec, l'original s'affiche (une requête perdue).
- La part réelle des photos hébergées sur ces CDN (par rapport aux envois des fournisseurs sur Vercel Blob, non redimensionnables sans coût) est inconnue. Elle détermine le gain réel.
- Photos envoyées par les fournisseurs : un redimensionnement à l'envoi (côté navigateur, avant l'upload) les rendrait légères sans service payant. Piste suivante.

## 5. Vérification sur Preview (procédure)
Vercel ne construit une Preview que pour les commits poussés **pendant qu'une PR est ouverte** (les envois antérieurs à l'ouverture de la PR sont « Ignored »).

1. Ouvrir la Preview de la PR sur mobile ou en émulation mobile (DevTools → Network, cache désactivé, profil « Slow 4G »).
2. Filtrer `640x640` : chaque URL AliExpress de carte doit répondre **200**, type `image/webp`, quelques dizaines de KiB. Une réponse 404 n'est pas grave (l'original s'affiche), mais elle annule le gain pour cette source.
3. Filtrer `api/categories` : **aucune** requête au chargement sur mobile ; sur desktop, une seule, environ 2,5 s après le chargement, ou au survol du menu « Catégories ».
4. Comparer le LCP (Performance → « Largest Contentful Paint ») avec la Preview de `main`, en navigation privée.
5. Si une source pose problème : `CATALOG_IMAGE_RENDITIONS=off` sur l'environnement Preview, puis redéploiement.
