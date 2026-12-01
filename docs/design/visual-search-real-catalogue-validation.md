# Validation de #67 sur le catalogue réel — procédure (autorisation fondateur du 01/12/2026, 19 h 11)

Statut : **préparée et testée, pas encore exécutée.** Aucun accès aux photos réelles n'existe depuis l'environnement de travail de la session C (§1). Conformément à l'autorisation (« si une permission manque, arrêter et signaler »), rien n'a été contourné.

## 1. Source des photos et blocage constaté
- **Où sont les photos** :
  - les URL sont en base : `AffiliateProduct.customImages` (photos propres à l'annonce) et `Product.images` (galerie) ;
  - les fichiers sont sur les CDN d'origine : AliExpress (`ae01.alicdn.com`, `*.aliexpress-media.com`), Vercel Blob (`*.public.blob.vercel-storage.com`) pour les photos envoyées par les fournisseurs, et quelques autres hôtes ;
  - le catalogue autorisé correspond au filtre `buyerListedAffiliateProductWhere`, celui du catalogue public.
- **Accès depuis l'environnement de la session C : aucun.**
  - Pas d'URL de base : aucun fichier `.env` ni variable `DATABASE_URL`, et l'hôte Neon est refusé par le proxy de sortie.
  - Les CDN `alicdn`, `aliexpress-media` et `blob.vercel-storage.com` sont refusés par le même proxy (vérifié le 01/12 à 19 h 15).
  - Aucun secret de base de données n'existe dans GitHub Actions.
  - Le site et les Previews sont en « Deployment Paused ».

## 2. Mode d'accès proposé (le moins de privilèges possible)

**A. Recommandé.** Le fondateur exécute, **sur son ordinateur**, un script en lecture seule fourni dans #67, puis connecte le dossier produit à la session via l'application Claude (« Ajouter un dossier »). Les photos sont lues dans ce dossier, sans autre accès.
```
DATABASE_URL='<url de la base>' npm run sample:visual-search -- --out ~/affisell-visual-sample --count 240
```
- **Lecture seule garantie par PostgreSQL lui-même** (`default_transaction_read_only=on`) : une écriture serait refusée.
- **Ce qui est lu** : identifiant produit, un identifiant d'annonce, la catégorie (slug) et les URL de photos des produits **visibles des acheteurs**. Aucun nom, prix, fournisseur, boutique ou personne.
- **Volume borné** : au plus 400 produits × 4 photos, chaque photo ≤ 5 Mo, en HTTPS. Par défaut, 240 produits × 3 photos, soit environ 700 photos et quelques dizaines de Mo.
- **Ce qui est écrit** : seulement le dossier local (photos et `manifest.json`).
- **Aucun secret** ne transite par la conversation ni par l'environnement de la session C.

**B. Alternative.** Ajouter à l'environnement de la session C une URL de base **en lecture seule** (un rôle Neon dédié, sans droits d'écriture) et autoriser les domaines des CDN dans les réglages réseau. C'est plus d'accès que nécessaire : non recommandé.

## 3. Méthode d'évaluation, fixée avant de voir les données (`evaluate_real_sample.py.txt`)
- **Séparation** par hachage de l'identifiant produit :
  - **30 % pour la calibration** : ces produits servent seulement à documenter ce qu'un recalibrage donnerait, jamais à ajuster les chiffres présentés ;
  - **70 % pour l'évaluation**, dont 80 % **indexés** (leur photo n° 0 entre dans l'index) et 20 % **absents** (laissés hors index).
- **Requêtes** :
  - **une autre vraie photo** du même produit indexé : c'est le cas réel « même produit, autre photo », impossible à mesurer sur le jeu de vêtements ;
  - une capture sociale simulée de la photo indexée ;
  - les produits absents, en photo et en capture : on compte les fausses alertes « Ce produit » ;
  - 19 images hors domaine.
- **Seuils figés** sur ceux du POC vêtements (0,85 / 0,065 / 0,70) pour les chiffres présentés.
- **Doublons** :
  - les fichiers identiques (même empreinte SHA-256) entre produits différents et les quasi-doublons (cosinus ≥ 0,97) sont **dénombrés** ;
  - quand le moteur répond par un tel jumeau au lieu du produit attendu, le cas est compté à part : c'est un doublon fournisseur, pas une erreur de reconnaissance ;
  - une « autre photo » identique octet pour octet à la photo indexée est **écartée**, pour éviter une fuite.
- **Résultats par catégorie** : bon produit en 1er, dans les 5 premiers, « Ce produit » juste ou faux.
- **Catalogue autorisé** : seuls les produits visibles des acheteurs sont échantillonnés et indexés. L'intégration réelle relira en plus chaque résultat contre le catalogue vivant (§6 de `visual-search-real-similarity.md`).
- **Vérification du code d'évaluation** : il a tourné sur un **faux échantillon** construit à partir du jeu vêtements CC0. Cela ne vérifie que son bon fonctionnement : **ces chiffres ne sont pas des résultats**.

## 4. Ce que le rapport final contiendra
Les points 1 à 10 demandés :
1. la source et le mode d'accès ;
2. les volumes consultés ;
3. la méthode et la répartition par catégorie ;
4. les dénominateurs exacts ;
5. les faux positifs et faux négatifs, avec des exemples ;
6. la comparaison avec le banc vêtements ;
7. le coût opérationnel ;
8. les limites ;
9. la recommandation ;
10. les étapes avant intégration.

Aucun chiffre ne sera extrapolé au-delà de l'échantillon.
