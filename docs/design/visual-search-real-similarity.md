# Recherche visuelle par similarité réelle — preuve de concept

Session C, 01/12/2026 (preuve renforcée le même jour à 19 h, §2 bis). Branche `design/session-c-visual-search-poc`. **Rien n'est branché dans l'application** : ce lot contient une mesure, un module pur (`lib/visual-search/match-tiers.ts`) et une proposition d'architecture. Aucun service payant n'est utilisé, aucune infrastructure n'est créée.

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
- *(Les chiffres ci-dessous sont précisés au §2 bis : dénominateurs, captures difficiles, hors domaine.)*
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

## 2 bis. Preuve renforcée : dénominateurs, matrices, fuite, captures difficiles, hors domaine

Données : `results2.json` (script `bench2.py.txt`, graine 7), `ood-calibration.json`.

### Ce que veulent dire « 100 % » et « 78 % »
Ce sont deux mesures différentes, sur les **mêmes 300 captures de produits présents** au catalogue.
- **100 % (300/300) = le bon produit classé 1er.** C'est un classement : la photo du produit est le premier résultat. On n'affirme pas pour autant à l'acheteur « c'est ce produit ».
- **78 % (234/300) = « Ce produit » affirmé, et c'est le bon.**
  - La règle affirme seulement quand le score est d'au moins 0,85 **et** que le 1er résultat a au moins 0,065 d'avance sur le 2e.
  - Les 66 autres captures sont présentées en « Produits ressemblants », avec le bon produit en tête.
  - **0 fois sur 300, la règle affirme « Ce produit » avec un mauvais produit.**
- **Fausses alertes sur les 300 captures de produits absents** : **0** « Ce produit » ; les 300 sont présentées en « ressemblants ». Le premier banc, avec un autre tirage, en comptait 1 sur 300 : l'ordre de grandeur honnête est **≤ 0,3 %**.

### Matrice de décision par type de capture

| Capture | Produits présents : bon produit 1er | Présents : « Ce produit » juste | Présents : « Ce produit » faux | Absents : « Ce produit » (fausse alerte) |
| --- | --- | --- | --- | --- |
| Standard (recadrage 80–95 %, ±2°, barres d'interface, JPEG 55) | 300/300 | 234/300 (78 %) | 0 | 0/300 |
| **Difficile** (recadrage 55–80 %, ±10°, éclairage ±35 %, couleurs ±40 %, flou, miroir, autocollant « PROMO », JPEG 25–45) | **199/300 (66 %)** | **31/300 (10 %)** | 0 | 0/300 |

**Lecture.**
- Sur des captures dégradées, la reconnaissance chute nettement.
- La règle reste **prudente** : elle n'affirme presque plus « Ce produit », mais elle ne se trompe jamais.
- C'est le comportement voulu : en cas de doute, on montre des produits ressemblants plutôt que d'affirmer à tort.

### Fuite entre index et requêtes
- Aucun fichier commun entre l'index (dossier `train`) et les requêtes (`validation` + `test`) : 0 sur 713.
- Photos de requête presque identiques à une photo indexée (cosinus ≥ 0,97) : 0. À un seuil de 0,93, il y en a 6 : elles sont **écartées** des requêtes « absent » et « ressemblant ».
- Les captures de produits présents sont tirées de l'index **volontairement** : c'est l'usage mesuré.

### « Ressemblant » : matrice de confusion
400 photos hors index, sans jumeau. Précision du 1er résultat : 74,5 % ; précision des 5 premiers : 70,7 % ; hasard : 14,3 %.

| vrai \ prédit | dress | hat | longsleeve | outwear | pants | shirt | shoes | shorts | skirt | t-shirt |
|---|---|---|---|---|---|---|---|---|---|---|
| dress | 12 | · | 5 | 1 | 2 | 2 | · | · | 1 | 5 |
| hat | · | 8 | 1 | · | · | · | 1 | · | · | · |
| longsleeve | 1 | · | 41 | 5 | 2 | 10 | · | 1 | · | 12 |
| outwear | 1 | · | 5 | 25 | 1 | 3 | · | · | · | · |
| pants | · | · | · | · | 47 | 1 | · | 2 | · | · |
| shirt | 2 | · | 4 | 3 | 1 | 21 | · | 1 | · | 1 |
| shoes | · | 2 | · | · | · | · | 52 | 1 | · | · |
| shorts | · | · | 2 | 1 | 4 | 4 | · | 21 | 2 | · |
| skirt | · | · | 2 | · | · | · | · | 4 | 7 | 1 |
| t-shirt | · | · | 3 | · | · | 1 | · | 1 | · | 64 |

- Les confusions sont « raisonnables » : manches longues, t-shirt et chemise entre eux ; robe et haut.
- Les chaussures (52/55), les pantalons (47/50) et les t-shirts (64/69) sont très bien reconnus.
- Robes (12/28) et jupes (7/14) sont les points faibles.

### Hors domaine (photos qui ne sont pas des vêtements)
- **Jeu** : 19 images publiques fournies avec scikit-image (chat, fusée, café, pièces de monnaie, texte, briques…), 5 captures chacune, soit 95 requêtes.
- **Défaut trouvé** : au seuil initial de 0,60, **44 %** de ces photos recevaient des « Produits ressemblants », par exemple des vêtements pour une photo de chat.
- **Seuil recalibré à 0,70** (`ood-calibration.json`) :
  - 98,2 % des requêtes vêtements gardent leurs résultats ;
  - 1,1 % des requêtes hors domaine en reçoivent à tort ;
  - 0 « Ce produit » hors domaine à tous les seuils.
- Le module est mis à jour en conséquence. **Limite** : ce jeu hors domaine est petit.

### Embeddings plus petits (projection ACP calculée sur l'index seul)

| Dimensions | Bon produit 1er (capture standard) | Précision à 5 (« ressemblant ») | Index int8 par produit |
| --- | --- | --- | --- |
| 1 280 | 99 % | 70,7 % | 1 280 o |
| 256 | 99 % | 71,2 % | 256 o |
| **128** | **99 %** | **71,1 %** | **128 o** |
| 64 | 98,3 % | 70,9 % | 64 o |

**128 dimensions suffisent sur ce jeu, soit 10 fois moins de place sans perte mesurée.**

### Ce qui n'a pas pu être fait, et pourquoi
- **Vraies captures d'applications** : aucun jeu dont les droits autorisent cet usage n'était accessible depuis l'environnement de travail. Les captures restent simulées.
- **Autres catégories que les vêtements** : aucun jeu multi-catégories sous licence libre n'était accessible (les CDN d'images sont bloqués). C'est la **première validation à faire** sur le vrai catalogue Affisell, en lecture seule.
- **CLIP** : poids non téléchargeables (HuggingFace inaccessible). Le banc est prêt à le recevoir.

**Rien de ce qui précède n'est une performance universelle** : ce sont des mesures sur des vêtements, avec des captures simulées.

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

## 6. Architecture provisoire : un index généré, versionné, régénérable (sans migration)

- **Modèle de référence** : MobileNetV2 fp32, puis projection ACP à 128 dimensions et quantification int8. Seuils liés à la version : `mobilenetv2-12/fp32/pool1280/v1`.
- **Contenu de l'index** : uniquement les annonces **autorisées à la vente**, avec le même filtre que le catalogue acheteur (`buyerListedAffiliateProductWhere`).
  - Une ligne par photo principale : `listingId`, empreinte, URL de la photo, horodatage.
  - **À chaque requête, les identifiants trouvés sont relus contre le catalogue vivant** avant affichage. Un produit retiré entre deux reconstructions n'est jamais proposé : on ne recommande jamais un produit absent du catalogue autorisé.
- **Synchronisation** :
  - à la publication ou à la modification d'une photo, l'annonce est encodée et ajoutée à un **journal d'ajouts** ;
  - une suppression ou une dépublication ajoute une **pierre tombale** ;
  - une **reconstruction complète** nocturne (cron) repart de zéro et vérifie la cohérence avec le catalogue.
- **Versionnement et retour arrière** :
  - chaque index est un fichier immuable nommé par version de modèle et empreinte du contenu ;
  - un petit fichier « pointeur » désigne l'index actif ;
  - revenir en arrière consiste à changer le pointeur. Rien n'est écrit dans la base.
- **Stockage** : un fichier dans le stockage objet existant. À 128 o par produit, cela fait 1,3 Mo pour 10 000 produits, 13 Mo pour 100 000, 128 Mo pour 1 million.
- **Recherche exhaustive mesurée** (numpy, un cœur du bac à sable) :

| Produits | 1 280 dimensions | 256 dimensions |
| --- | --- | --- |
| 10 000 | 23 ms | 4,6 ms |
| 100 000 | 315 ms | 61 ms |
| 1 000 000 | 3,8 s | 575 ms |

- **Lecture des mesures** :
  - jusqu'à **100 000 produits**, la recherche exhaustive en 128 ou 256 dimensions suffit, sans infrastructure ;
  - à **1 million**, il faut un index approché (HNSW en mémoire ou pgvector). Cela passe par une migration ou un service, donc une **décision fondateur** à prendre le moment venu.
- **Coordination** :
  - A : conséquences sur le catalogue (événements de publication et de retrait) ;
  - B : quotas (la recherche reste limitée par #53, mais ne coûte plus d'appel IA).

## 7. Innovations commerciales évaluées

| Innovation | Valeur commerciale | Complexité | Risque de faux positif | Garde-fous (catalogue autorisé) |
| --- | --- | --- | --- | --- |
| **« Retrouver ce produit » depuis une capture sociale** | **Très haute** : cœur du commerce social (un produit vu sur TikTok, achetable en 1 geste) | Moyenne (index + page de résultats) | Mesuré : 0 « Ce produit » erroné sur 600 captures ; mais en capture dégradée, on affiche « ressemblants » | Résultats relus contre le catalogue vivant ; jamais de produit hors catalogue ; mention « Recherche par image » |
| **Doublons et équivalents entre fournisseurs** | Haute : catalogue propre, comparaison de prix, lutte contre les copies | Faible (même index, comparaison hors ligne) | Moyen : deux produits différents photographiés sur le même fond. **Toujours une suggestion à valider**, jamais une fusion automatique | Pour un fournisseur, comparer seulement ses propres fiches (règle déjà en place pour les doublons) ; côté acheteur, « Aussi chez… » uniquement entre annonces autorisées |
| **« Cette robe, mais en bleu »** (image + texte) | Très haute, mais elle exige un modèle image-texte | Haute | Élevé sans modèle adapté | À ne lancer qu'avec CLIP ou équivalent mesuré ; sinon, puces de couleur et de catégorie sur les résultats « ressemblants » (sans IA) |

## 8. Ce qui reste à décider (fondateur)
- Où stocker les empreintes :
  - une colonne vectorielle (migration) ;
  - un fichier d'index régénéré par cron (sans migration) ;
  - des `ProductAttribute` réservés (mais 1,28 Ko par produit, c'est lourd pour cet usage).
- Le modèle : MobileNetV2 (mesuré, petit) ou un modèle de type CLIP (meilleur, plus lourd, à mesurer).
- Proposer ou non l'encodage sur le téléphone.
