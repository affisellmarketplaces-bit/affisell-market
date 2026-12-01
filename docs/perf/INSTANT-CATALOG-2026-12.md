# Catalogue instantané : blur-up depuis la vraie photo et préchargement à l'intention

Session C, 01/12/2026. Branche `perf/session-c-instant-catalog`, empilée sur #52 : elle réutilise ses déclinaisons d'image du CDN source. Rien n'est fusionné ni déployé.

## 1. Blur-up depuis la vraie photo

**Principe.**
- Chaque carte reçoit la **même photo en 50 px**, demandée au même CDN source. Seule la convention d'URL change : `_50x50q50.jpg_.webp` pour AliExpress, `width=50` pour Shopify, `_SL50_` pour Amazon, `w=50` pour Unsplash.
- Cette miniature est affichée floutée dans le cadre de la carte, sous la photo nette. Elle est masquée dès que la photo nette est chargée ou en échec.
- Il n'y a ni génération, ni couleur dominante, ni image de stock. Un hôte qui ne sait pas redimensionner (Vercel Blob, proxy interne) n'a **aucune** miniature : la carte garde son cadre neutre.

**Robustesse.**
- Une miniature en échec se masque toute seule.
- Une photo nette déjà chargée avant l'hydratation masque quand même sa miniature (contrôle au montage, même mécanisme que la reprise d'erreur de #52).
- Les PNG transparents ne laissent pas voir de flou en dessous, puisque la miniature est masquée après le chargement.
- La miniature est purement décorative (`alt=""`, `aria-hidden`).

**Préférences de l'utilisateur.**
- Data Saver : les miniatures ne sont pas demandées après l'hydratation.
- Réduction des animations : la miniature disparaît sans fondu.

**Interrupteur** : `CATALOG_IMAGE_PLACEHOLDERS=off` (côté serveur, effectif après redéploiement).

### Mesures

Banc local reproductible :
- appareil : mobile 375 × 667, DPR 2, CPU ×4 ;
- grille de 24 cartes réelles (`ProductCard`), dont 6 visibles ;
- CSS servi compressé (96 Ko, comparable aux 110 Ko de la production) ;
- CDN émulé avec de vraies photos ;
- 5 passages en cache froid (médiane) et 3 en cache chaud.

Données : `bench-2026-12-01/blur-up.json` ; scripts : `bench-2026-12-01/harness/`.

| Réseau, cache | Indicateur | Sans | Avec | Écart |
| --- | --- | --- | --- | --- |
| 4G lente, froid | 1er visuel par carte (moyenne) | 2 129 ms | **1 053 ms** | **−51 %** |
| | 1er visuel des 6 cartes | 4 126 ms | **2 104 ms** | **−49 %** |
| | Photo nette, moyenne / toutes | 2 129 / 4 126 ms | 2 109 / 4 179 ms | dans le bruit |
| | LCP Chrome | 1 920 ms | 1 960 ms | +2 % |
| 3G lente, froid | 1er visuel par carte (moyenne) | 8 712 ms | **3 234 ms** | **−63 %** |
| | 1er visuel des 6 cartes | 22 058 ms | **7 062 ms** | **−68 %** |
| | Photo nette, moyenne / toutes | 8 712 / 22 058 ms | 8 786 / 22 300 ms | +0,8 % / +1,1 % |
| | LCP Chrome | 6 384 ms | 6 556 ms | **+2,7 %** (coût réel) |
| 4G lente, chaud | 1er visuel des 6 cartes | 2 023 ms | **265 ms** | −87 % |
| 3G lente, chaud | 1er visuel des 6 cartes | 7 301 ms | **523 ms** | −93 % |

**Lecture honnête.**
- **Gain** : chaque carte montre son produit, flou mais reconnaissable, 2 à 3 fois plus tôt, et 8 à 14 fois plus tôt quand les photos sont déjà en cache, car le décodage d'une miniature est quasi immédiat.
- **Pas de faux gain sur le LCP.** Chrome n'a jamais retenu la miniature comme élément LCP (`lcp_est_le_flou: false` sur tous les passages). Le LCP mesure donc toujours la photo nette.
- **Coût** : 13 requêtes supplémentaires au chargement en 4G lente et 23 en 3G lente, de 0,3 à 0,7 Ko chacune dans le banc. En 3G lente, cela retarde le LCP d'environ 170 ms (+2,7 %, au-delà du bruit, qui est d'environ ±40 ms) ; en 4G lente, l'effet est dans le bruit.

**Variantes testées et écartées** (`blur-up-variants-slow3g.json`) :
- `fetchpriority="low"` sur les miniatures : aucun effet mesurable ;
- miniatures des cartes hors écran chargées par un observateur à 200 px : 31 requêtes au lieu de 48, mais le coût sur le LCP reste le même (+144 ms) et le gain perçu baisse (7,1 s → 10,4 s pour les 6 cartes).

**Conclusion** : le coût vient des 4 miniatures prioritaires, pas des cartes hors écran. La version retenue est la plus simple : chargement paresseux natif du navigateur.

## 2. Préchargement complet des fiches seulement à l'intention

**Constat dans le code.**
- `ProductCard` passait par `FastLink`, dont la valeur par défaut est `prefetch={true}`.
- La carte de la grille d'accueil (`CatalogCard`) et le shell « glass » faisaient pareil.
- Pour une route dynamique comme la fiche produit (`headers()`), `true` signifie que Next.js **rend la fiche entière sur le serveur, lectures en base comprises, pour chaque carte qui entre à l'écran**, et envoie le résultat au téléphone pendant que les photos chargent.

**Désormais** (API Next.js documentée uniquement) :
- à l'écran, `prefetch={null}`, le mode « auto » : Next ne précharge que la coquille, jusqu'au `loading.tsx` de la fiche (squelette, sans données produit) ;
- l'intention fait passer la carte à `true`, c'est-à-dire à la fiche complète. L'intention, c'est :
  - **le pointeur posé** sur la carte pendant 120 ms (un pointeur qui ne fait que traverser la grille ne compte pas),
  - le focus clavier,
  - un clic souris ou stylet,
  - **un doigt relevé sans avoir glissé** (un toucher, pas le début d'un défilement),
  - **un regard** : sur mobile, le défilement s'arrête 1,2 s avec une carte au milieu de l'écran (au moins 60 % visible et centrée).
- **Correction du 01/12 après mesure** : la première version comptait le doigt posé (`touchstart`). Sur téléphone, chaque défilement commence par un doigt posé sur la carte qui se trouve dessous. Mesuré avec 8 défilements au doigt :
  - avant (`prefetch={true}`) : 18 à 20 fiches rendues côté serveur ;
  - version 1 (doigt posé) : 7 ;
  - **version 2 (toucher sans glisser) : 1**, qui est le regard final.
  - Les temps de toucher sont inchangés : contenu en 125 ms après un regard, 428 ms pour un toucher immédiat. Données : `bench-2026-12-01/intent-prefetch-touch-scroll.json`.
- Le regard est limité à 6 cartes par page. Il est coupé en Data Saver et sur une connexion 2G ou 3G.
- `FastLink` respecte désormais un `null` explicite ; ses autres usages ne changent pas.

### Mesures

Vraie compilation de production Next 16.2.6 :
- application minimale avec une grille de 24 liens ;
- fiche dynamique avec `loading.tsx` et une lecture en base simulée de 150 ms ;
- mobile en 4G lente, CPU ×4, médiane de 3 passages.

Données : `bench-2026-12-01/intent-prefetch.json`.

| Parcours | Indicateur | Avant (`true`) | Après (intention) |
| --- | --- | --- | --- |
| Chargement de la grille | Fiches rendues côté serveur | 8 | **0** |
| Défilement des 24 cartes | Fiches rendues côté serveur | 24 | **1 à 2** (−92 %) |
| | Charge RSC téléchargée | 77 Ko | **41 à 43 Ko** (−44 %) |
| Regarder la carte, puis toucher | Toucher → contenu | 120 ms | **112 ms** (identique) |
| Toucher aussitôt, sans regard | Toucher → cadre de la fiche | 105 ms | 113 ms (identique) |
| | Toucher → contenu | 123 ms | **436 ms (+313 ms)** |

**Lecture honnête.**
- **Gain** : le serveur ne rend plus 24 fiches pour une seule ouverte. Cela supprime des invocations de fonctions et des lectures en base, et libère la bande passante du téléphone pendant le chargement des photos.
- La fiche de ce banc est légère. La vraie fiche (galerie, description, suggestions) pèse davantage, donc **l'économie d'octets réelle est supérieure** ; le nombre de rendus serveur, lui, est exact.
- **Coût** : pour un toucher immédiat, sans survol ni regard, le contenu arrive environ 300 ms plus tard. Le cadre de la fiche apparaît toujours instantanément. Sur un vrai téléphone, le `touchstart` précède le clic de 50 à 150 ms et réduit cet écart ; l'automatisation du banc, elle, touche en 0 ms. C'est le pire cas.

**Deuxième correction du 01/12 (souris).** Le survol immédiat avait le même défaut que le doigt posé : un pointeur qui traverse la grille pour aller ailleurs survole des cartes sans les viser. Mesuré au bureau (1280 × 800), zigzag sur 3 rangées puis arrêt en bas :
- version sans délai : **5** fiches rendues ;
- avec un repos de 120 ms : **3**, dont 1 qui est le vrai arrêt du pointeur en fin de geste ;
- le prefetch complet d'avant #56 en rendait 8 dès le chargement.

Données : `bench-2026-12-01/intent-prefetch-hover-sweep.json`.

## 3. Prochaines étapes de mesure

Elles sont prévues sur Preview quand les déploiements seront de nouveau servis : le 01/12, la production comme les Previews répondaient « Deployment Paused » (HTTP 402).
- **Lighthouse CI** : le LCP de l'accueil ne doit pas régresser. Le catalogue en CI est vide (pas de base), donc la CI ne verra que l'absence de régression.
- **Réseau du navigateur sur `/marketplace`** : moins de requêtes `_rsc` au défilement ; miniatures `_50x50q50.jpg_.webp` servies en 200 par le CDN AliExpress. La convention de taille 50 px n'a pas encore été vérifiée sur le CDN réel. Si elle était refusée, la miniature se masquerait d'elle-même et la carte serait identique à #52.

## 4. Étape 3 — miniatures intégrées au HTML pour les 4 premières cartes (branche `perf/session-c-inline-placeholders`, empilée sur #56)

**Constat mesuré (§1).** Le coût du blur-up en 3G lente (+2,7 % de LCP) vient des 4 miniatures prioritaires. Ce sont 4 requêtes de plus au tout début de la page, en concurrence avec la photo LCP. Les miniatures des cartes hors écran n'y sont pour rien.

**Principe.**
- Les miniatures des 4 premières cartes de l'accueil sont **intégrées au HTML** sous forme d'URI `data:`, d'environ 0,4 à 1,5 Ko chacune.
- Elles sont obtenues **à l'intérieur du cache** de la liste d'accueil (`lib/cache/home-products.ts`). Chaque régénération va donc chercher au plus 4 miniatures minuscules, et chaque visite servie depuis le cache ne coûte rien.

**Sécurité.**
- Seule l'URL exactement égale à `catalogCardPlaceholderUrl(imageOriginal)` est demandée : uniquement les CDN connus, à la convention 50 px. Aucune URL arbitraire, donc pas de risque SSRF.
- HTTPS uniquement, sans redirection, avec un délai de 400 ms. Le contenu doit être une image WebP, JPEG ou PNG de 2 Ko au plus.
- Jamais d'exception : en cas d'échec, la miniature réseau de #56 est conservée.
- Mémoire par instance : un succès est gardé 24 h, un échec 10 min.

**Validation côté client.** Une URI `data:` n'est acceptée que si elle est une image en base64 de taille bornée (`isInlinePlaceholderDataUri`). Le SVG et le HTML sont refusés.

**Interrupteur** : `CATALOG_INLINE_PLACEHOLDERS=off`.

| Médiane de 5 passages, cache froid | Sans blur-up | Blur-up réseau (#56) | **Blur-up intégré** |
| --- | --- | --- | --- |
| 3G lente — 1er visuel moyen | 8 724 ms | 3 199 ms | **2 617 ms** |
| 3G lente — 1er visuel des 6 cartes | 22 052 ms | 6 949 ms | **6 881 ms** |
| 3G lente — LCP | 6 400 ms | 6 488 ms | **6 388 ms (= sans blur-up)** |
| 3G lente — photo nette moyenne | 8 724 ms | 8 761 ms | **8 630 ms** |
| 4G lente — 1er visuel moyen | 2 151 ms | 1 037 ms | **840 ms** |
| 4G lente — LCP | 1 948 ms | 1 936 ms | **1 888 ms** |

**Conclusion** : le coût du blur-up sur le LCP disparaît, et le premier visuel des cartes du haut s'affiche encore plus tôt. Données : `bench-2026-12-01/blur-up-inline.json`.

**Limite** : seul l'accueil est concerné. La première page de `/marketplace` passe par un autre chargeur et garde la miniature réseau ; c'est la prochaine étape si la Preview confirme le gain.
