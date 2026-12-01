# Recherche visuelle par similarité réelle — preuve de concept

Session C, 01/12/2026. Branche `design/session-c-visual-search-poc`. **Rien n'est branché dans l'application** : ce lot contient une mesure, un module pur (`lib/visual-search/match-tiers.ts`) et une proposition d'architecture. Aucun service payant n'est utilisé, aucune infrastructure n'est créée.

## 1. Point de départ

Deux routes servent aujourd'hui la recherche par photo :

| Route | Principe | Coût |
| --- | --- | --- |
| `search-by-photo` (caméra de l'en-tête) et `agent/vision` (agent) | Un modèle de vision payant (Groq) transforme la photo en mots-clés, puis la recherche texte prend le relais | **Un appel payant par recherche** |
| `/api/search/visual` | Requête en base et **scores de similarité inventés** (« 95–97 % », commentaire « no real embeddings yet ») ; branchée nulle part | Aucun, mais résultat trompeur |

Le passage par des mots-clés perd ce qu'une photo exprime mal en mots : une coupe, un motif, une couleur exacte. Il ne sait pas non plus dire « c'est exactement ce produit ».

## 2. Banc de mesure

**Données.** Jeu public CC0 *clothing-dataset-small* : 3 781 vraies photos de vêtements, 10 catégories. 3 068 photos forment le catalogue. Les autres servent de requêtes et ne sont **pas** dans le catalogue.

**Deux usages mesurés :**
1. **« C'est ce produit-là ».** Un acheteur fait une **capture d'écran** d'un produit vu sur un réseau social. La capture est simulée à partir de 300 photos du catalogue : recadrage de 80 à 95 %, rotation de ±2°, luminosité de ±10 %, barres d'interface avec du texte (« @shop.style · Suivre », « Lien en bio ! #promo -40 % »), redimensionnement à 360 px, JPEG de qualité 55. On compte aussi 300 captures de photos **absentes** du catalogue, pour mesurer les fausses alertes.
2. **« Quelque chose comme ça ».** 300 photos hors catalogue. Une réponse est juste si les 5 premiers résultats sont de la même catégorie. Le hasard donne 14,3 %.

**Méthodes comparées** (toutes gratuites, exécutées en local sur le processeur) :

| Méthode | Bon produit en 1er sur une capture | « Ce produit » reconnu avec ≤ 1 % de fausses alertes | Pertinence « ressemblant » (précision à 5) | Encodage par image | Recherche sur 3 068 produits | Index par produit |
| --- | --- | --- | --- | --- | --- | --- |
| Hachage perceptuel (pHash, 64 bits) | 23,7 % | 4,7 % | 33,6 % | 1,5 ms | 0,2 ms | 8 o |
| Histogramme de couleurs | 51,7 % | 0,7 % | 19,5 % | 5 ms | 0,3 ms | 512 o |
| **MobileNetV2, empreintes de 1 280 valeurs** | **100 %** | **78 %** (règle d'écart) | **74,1 %** | 6,7 ms | 1 ms | 5 Ko |
| MobileNetV2, modèle int8 (3,6 Mo) | 99,7 % | 81,7 % | 74,1 % | 4,5 ms | 1,3 ms | 5 Ko |
| **MobileNetV2, index int8** | **100 %** | **79 %** | **74,1 %** | 7 ms | 1 ms | **1,28 Ko** |

Données et scripts : `docs/design/visual-search-poc/`. Modèle : MobileNetV2 du *ONNX Model Zoo*, couche de mise en commun à 1 280 valeurs, similarité cosinus.

**Constats.**
- **Le hachage perceptuel échoue sur les captures d'écran** (23,7 %) : le recadrage et les barres d'interface le désorientent. Il n'est utile que pour les doublons quasi parfaits, par exemple pour détecter qu'un fournisseur a publié deux fois la même photo.
- **Des empreintes d'image d'un petit modèle gratuit retrouvent 100 % des produits capturés.** Elles servent 74 % de résultats de la bonne catégorie, soit 5 fois le hasard, et cela sans aucun appel payant.
- **L'index en int8 coûte 4 fois moins de place sans aucune perte mesurée** : 10 000 produits tiennent dans 12,8 Mo.
- **Règle « Ce produit » retenue** : score d'au moins 0,85 **et** au moins 0,065 d'avance sur le 2e résultat. Sur les captures de produits du catalogue, elle reconnaît le produit 78 % du temps, sans aucune erreur d'attribution. Sur les captures de produits hors catalogue, elle se trompe 0,33 % du temps (1 sur 300). Données : `exact-rule.json`.
- **Le score ne dit pas si un résultat « ressemblant » est juste.** La précision reste autour de 75 % quel que soit le seuil (`calibration.json`). Il ne faut donc **jamais afficher de pourcentage**, mais présenter des niveaux (§4).

**Limites du banc.**
- Un seul domaine : vêtements, fond plutôt neutre.
- Les captures sont simulées ; elles ne viennent pas de vraies applications.
- Pas de requêtes hors domaine, du type « photo d'un salon ».
- MobileNetV2 est un modèle de classification ImageNet, pas un modèle image-texte comme CLIP. CLIP n'a pas pu être testé : ses poids ne sont pas téléchargeables depuis le bac à sable. Le banc est prêt à le recevoir.

## 3. Comparaison technique, économique et produit

| Option | Pertinence | Coût par recherche | Coût fixe | Confidentialité | Effort |
| --- | --- | --- | --- | --- | --- |
| A. Actuel : modèle de vision payant vers mots-clés | Bonne pour « un sac en cuir marron », faible pour « ce produit exact » | 1 appel payant | 0 | La photo part chez le fournisseur d'IA | Fait |
| **B. Empreintes d'image côté serveur** (MobileNetV2 int8, 3,6 Mo, dans une fonction) | « Ce produit » 100 % en 1er ; « ressemblant » 74 % | Quelques ms de processeur, **aucun appel payant** | Encodage du catalogue à la publication (~7 ms par photo, soit ~70 s pour 10 000) ; index de 13 Mo pour 10 000 produits | La photo reste chez Affisell | 16–24 h |
| C. Empreintes **sur le téléphone** (onnxruntime-web, mêmes 3,6 Mo) | Comme B | 0 côté serveur | Téléchargement du modèle (~3,6 Mo + moteur WASM) | La photo **ne quitte pas le téléphone** | +8–12 h ; Wi-Fi et appareils capables seulement |
| D. Modèle image-texte de type CLIP | Meilleur pour le « ressemblant » et la recherche « photo + mots » | Comme B, mais modèle nettement plus lourd (à mesurer) | Comme B | Comme B | À évaluer : poids indisponibles ici |
| E. API de recherche visuelle hébergée | Bonne | Payante, par requête et par stockage | Abonnement | Données chez un tiers | Faible, mais coût et dépendance |

**Recommandation : un hybride, sans nouveau service payant.**
1. **B en premier** pour les deux usages. Le niveau « Ce produit » est fiable ; le niveau « Produits ressemblants » est présenté honnêtement.
2. **A en repli seulement** quand B ne trouve rien d'assez proche (niveau `none`). La plupart des recherches ne paient alors plus d'appel IA.
3. **Cache par empreinte** : la même photo ne coûte qu'une fois. C'est déjà fait côté client dans #54 ; côté serveur, c'est le contrat proposé à B.
4. **C plus tard**, comme option de confidentialité sur Wi-Fi.
5. **D quand les poids pourront être évalués** : CLIP permettrait « cette robe, mais en bleu ».

## 4. Expérience proposée quand la similarité est incertaine
- **« Ce produit »** (niveau `exact`) : la fiche du produit en premier, puis les autres vendeurs et les variantes.
- **« Produits ressemblants »** (niveau `similar`) :
  - une grille classée **sans aucun pourcentage** ;
  - des puces pour affiner : catégorie détectée, couleur dominante, « ajouter un mot ».
- **Rien d'assez proche** (niveau `none`) : un message honnête (« Nous n'avons pas trouvé ce produit ») et une recherche par mots-clés en repli.
- **Indication** : la mention « Recherche par image » sur les résultats, comme pour tout ce qui est produit par l'IA.

Le module `lib/visual-search/match-tiers.ts` encode ces niveaux et les seuils calibrés, liés à une version de modèle ; 6 tests.

## 5. Abus et coûts
- **Le coût marginal d'une recherche B est du temps de processeur.** La limite de débit de #53 reste utile contre la saturation, et un abus ne coûte plus d'appel IA.
- **Taille** : l'image est déjà compressée côté client (#54) ; le serveur doit refuser au-delà d'environ 1 Mo.
- **Évolutivité** : une recherche exhaustive en int8 se mesure en millisecondes pour 10 000 produits. Au-delà de 100 000 produits, il faudra un index approché, via pgvector (migration, donc votre décision) ou un index en mémoire chargé depuis le stockage.

## 6. Ce qui reste à décider (fondateur)
- Où stocker les empreintes :
  - une colonne vectorielle (migration) ;
  - un fichier d'index régénéré par cron (sans migration) ;
  - des `ProductAttribute` réservés (mais 1,28 Ko par produit, c'est lourd pour cet usage).
- Le modèle : MobileNetV2 (mesuré, petit) ou un modèle de type CLIP (meilleur, plus lourd, à mesurer).
- Proposer ou non l'encodage sur le téléphone.
