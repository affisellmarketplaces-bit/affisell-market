# Routes IA : qui les appelle, qui en a besoin, comment protéger les coûts sans casser l'achat

Session C, 01/12/2026. Ce document complète l'audit backend de la session B (#53, suivi « session ou quota pour les routes IA payantes ouvertes sans session »). Il ne le refait pas : il part du **frontend**, c'est-à-dire qui appelle chaque route, sur quelle page, et pour quel public. Constats faits en lecture du code de `main` (`4e6dfdf12`), sans aucun appel aux routes en ligne.

## 1. Carte des appels

| Route | IA réellement appelée | Appelant(s) frontend | Public visé | Protection constatée |
| --- | --- | --- | --- | --- |
| `POST /api/agent/vision` | Groq vision (payant) | `components/AgentChat.tsx` → page publique `/[locale]/agent` (« Agent d'achat », photo jointe) | **Acheteurs, connectés ou non**, usage légitime | Aucune session, aucune limite de débit, aucune taille maximale côté serveur |
| `POST /api/marketplace/search-by-photo` *(hors liste de B)* | Groq vision (payant) | `PhotoSearchButton` dans `BuyerHeroSearch` et `nav-header-search` (en-tête public de toutes les pages acheteur) | **Acheteurs anonymes**, usage légitime | Limite de débit Redis, 10 requêtes par minute et par IP ; l'image est compressée avant l'envoi. C'est le modèle à suivre. |
| `POST /api/search/visual` | **Aucune IA** (requête en base + scores de similarité **fictifs** : « Demo scores … no real embeddings yet ») | `components/visual-search-modal.tsx`, qui **n'est importé nulle part** | Aucun | Limite en mémoire (24 par minute) |
| `POST /api/inpaint` | HuggingFace Stable Diffusion inpainting (payant ou quota) | **Aucun** : le studio photo utilise un inpainting local (`lib/photo-studio-translate-render.ts`) | Aucun | Aucune |
| `POST /api/ai/suggest-specs` | Groq (payant) | **Aucun** | Aucun | Aucune |
| `POST /api/ai/fill-specs` | Groq vision (payant) + lecture de toutes les catégories | `components/supplier/ProductSpecsTable.tsx` (tableau de bord fournisseur) | **Fournisseurs connectés uniquement** | Aucune |
| `POST /api/ai/analyze-product` (InstantScan) | Groq | `lib/instantscan/analyze-fetch.ts` (fournisseur) | Fournisseurs connectés | Contrôle d'accès, cache et limite de débit |
| `POST /api/ai/margin-analysis` | Groq | `components/supplier/smart-margin-ai-panel.tsx` | Fournisseurs connectés | Contrôle d'accès et limite de débit |
| `POST /api/ai/store-avatar` | Groq vision | `components/store-profile-settings.tsx` (paramètres de la boutique) | Marchands connectés | `auth()` |
| `POST /api/ai/pricing` | **Aucune IA** (multiplicateurs fixes) | **Aucun** | — | Aucune (pas de coût) |
| `POST /api/ai/style-advice` | **Aucune IA** (phrases modèles) | **Aucun** | — | Aucune (pas de coût) |
| `GET /api/ai/test-key` | Liste des modèles Groq (gratuit) | **Aucun** | Admin | `requireAdminSession` |
| `POST /api/ai/personalized-menu` | — (la route **n'existe pas**) | `CategoryDrawer`, seulement si `localStorage.browsing_history` existe, or rien ne l'écrit : **jamais appelé** | — | — |

Trois enseignements.
- **Une seule route IA payante ouverte a un vrai usage public : `/api/agent/vision`.** La seconde route publique, `search-by-photo`, est déjà limitée.
- **`/api/inpaint` et `/api/ai/suggest-specs` sont payantes, ouvertes et n'ont aucun appelant.** Ce sont les cibles les plus rentables pour un abus, et les fermer ne coûte rien côté expérience.
- **`/api/ai/fill-specs` ne sert qu'au tableau de bord fournisseur.** Exiger une session fournisseur n'a aucun impact sur l'expérience.

À signaler aussi : `/api/search/visual` renvoie des pourcentages de similarité inventés. Elle n'est branchée nulle part aujourd'hui. Mais si quelqu'un réactivait la modale, l'acheteur verrait des scores fictifs présentés comme réels, ce qui contredit la règle « IA toujours honnête ».

## 2. Impact de chaque mesure possible

| Mesure | Routes concernées | Effet sur l'expérience et la conversion | Verdict |
| --- | --- | --- | --- |
| Retirer la route, ou la réserver aux admins | `inpaint`, `suggest-specs`, `search/visual`, `pricing`, `style-advice` | Nul : aucun appelant | **Oui**, gain de coût immédiat |
| Session obligatoire + rôle fournisseur | `fill-specs` (et confirmer pour `analyze-product`, `margin-analysis`) | Nul : l'interface n'existe que dans le tableau de bord | **Oui** |
| Session obligatoire pour tous | `agent/vision`, `search-by-photo` | **Négatif** : la recherche par photo est un point d'entrée de l'acheteur anonyme. Obliger à créer un compte avant le premier essai casse la découverte. | **Non** |
| Quota par appareil et par IP, plus généreux pour les connectés | `agent/vision`, `search-by-photo` | Neutre pour un vrai acheteur (1 à 3 photos par visite), bloquant pour un script | **Oui** |
| Mur souple au-delà du quota anonyme (« Connectez-vous pour continuer ») à la place d'une erreur | idem | Positif : transforme l'usage intensif en création de compte | **Oui** |
| CAPTCHA systématique | idem | Négatif : friction à chaque recherche | **Non** (uniquement en escalade, et un service externe demande votre accord) |
| Coupe-circuit budgétaire global (compteur de dépense IA du jour, puis bascule sur la recherche texte) | toutes les routes IA payantes | Dégradé mais fonctionnel en cas d'attaque distribuée | **Oui**, filet de sécurité |

## 3. Stratégie recommandée, par ordre de rentabilité

1. **Fermer ce qui ne sert pas** : `inpaint`, `suggest-specs`, puis les routes non-IA orphelines. Aucun risque pour l'expérience. *(Backend : domaine de B.)*
2. **Réserver aux marchands ce qui n'existe que dans le tableau de bord** : `fill-specs` (session + rôle fournisseur, comme `ai-product-draft`). *(Backend : B.)*
3. **Garder la recherche visuelle publique, mais bornée.** Un même limiteur Redis pour `agent/vision` et `search-by-photo` (modèle : `rateLimitResponseAsync`).
   - **Quotas** : anonyme, environ 5 analyses par 24 h par appareil et IP ; connecté, environ 30.
   - **Au-delà** : un 429 explicite que l'interface affiche comme une invitation à se connecter.
   - **Garde-fous** : taille maximale côté serveur et contrôle du type MIME. *(Backend : B. Seuils à valider par vous.)*
4. **Ne jamais payer deux fois la même image.**
   - Côté serveur : un cache par empreinte SHA-256 de l'image normalisée, valable 24 h. Il renvoie les mêmes mots-clés et couvre les relances, les doubles clics et les captures d'écran du même produit qui circulent.
   - Côté client, **fait sur la branche C** (§4).
5. **Envoyer moins de pixels.** Pour extraire des mots-clés, 768 px suffisent. **Fait côté client pour l'agent** (§4) ; `search-by-photo` le faisait déjà.
6. **Unifier les deux routes de recherche par photo.** Elles font la même chose : image, puis mots-clés, puis produits. Les unifier donnerait un seul limiteur, un seul cache, un seul modèle et une seule mesure de coût.
7. **Coupe-circuit budgétaire** : un compteur journalier d'appels IA payants dans Redis. Au-delà d'un seuil que vous fixez, la recherche par photo propose la recherche texte au lieu d'appeler le modèle.

### Pistes d'IA plus efficiente (exploration, rien n'est construit)

- **Similarité visuelle réelle, calculée à l'avance.** Le catalogue est encodé une fois, hors ligne (embeddings d'image, par exemple CLIP et pgvector). À chaque requête, il ne reste qu'un encodage d'image et une recherche des plus proches voisins, sans modèle de langage. C'est moins cher et plus juste que des mots-clés. Cela remplacerait aussi les scores fictifs de `/api/search/visual` par de vrais scores.
- **Encodage sur l'appareil (WebGPU ou WASM)**, pour un coût serveur nul et une photo qui ne quitte pas le téléphone. Limite honnête : le modèle pèse plusieurs dizaines de Mo, ce qui est inacceptable en mobile lent. La piste n'est envisageable qu'en Wi-Fi, sur un appareil capable, et en repli sur le serveur.
- **Pré-filtre local gratuit** : refuser avant l'envoi une image vide, uniforme ou minuscule.

## 4. Fait sur la branche `design/session-c-ai-endpoints-frontend` (frontend seul, réversible, sans toucher aux routes)

L'agent d'achat (`components/AgentChat.tsx`) :
- **compresse la photo avant l'envoi** : 768 px au plus, en JPEG 0,82, avec le même utilitaire que la recherche par photo de l'en-tête (`compressImageFileToDataUrl`). Le fichier original d'un téléphone, de 3 à 12 Mo, n'est plus envoyé : l'envoi est plus rapide en mobile lent et le modèle reçoit au plus 768 px ;
- **accepte enfin les photos de téléphone**. Le plafond passe de 5 à 20 Mo pour le fichier choisi, puisque seule la copie compressée part ; les photos de plus de 5 Mo étaient jusqu'ici refusées ;
- **n'analyse pas deux fois la même photo pendant la visite** : cache en mémoire de l'onglet, clé SHA-256 de l'image compressée, 8 entrées au plus, rien n'est stocké ;
- envoie la photo en JSON (`{ image }`), format que la route accepte déjà. **Le contrat de la route n'est pas modifié.**

**Mesure** (Chrome, la vraie fonction de compression) : sur une photo de téléphone de 12 Mpx (4032 × 3024, 4 607 Ko), l'envoi passe à **115 Ko**, soit **−97,5 %**. La compression prend 119 ms. Avant, la route recevait le fichier brut et l'envoyait au modèle en base64, soit environ 6,1 Mo par analyse. Avec l'upload d'un réseau 4G lent (750 kbit/s), l'envoi seul passe d'environ 49 s à environ 1,2 s.

Ces changements n'empêchent pas un abus : un script appelle la route directement. Ils réduisent le coût et le temps de chaque usage légitime. La protection contre l'abus reste du côté serveur (§3, points 1 à 3, domaine de B).

## 5. Compatibilité avec #53 (session B), vérifiée le 01/12 sur `7e819676a`

Vérification faite par lecture du diff de #53, sans refaire son audit.

| Point | #53 (backend) | #54 (frontend) | Compatible ? |
| --- | --- | --- | --- |
| `/api/agent/vision` | Limite par visiteur : 10 requêtes par minute (`rateLimitResponse`, mémoire) ; réponse 429 `{ error: "rate_limit", retry_after_sec }` | Envoie `{ image }` en JSON (format déjà accepté) ; lit le 429 et affiche « réessayez dans N s » avec la recherche texte comme alternative | **Oui** |
| Clé de la limite | `rateLimitClientKey` : vraie IP du visiteur derrière Cloudflare (`trustedClientIp`) | Aucune influence : le frontend n'envoie aucun en-tête d'IP | Oui |
| `fill-specs`, `suggest-specs`, `inpaint` | Fournisseur ou admin connecté, plus limite par utilisateur | Non concernés : `fill-specs` n'est appelée que depuis le tableau de bord fournisseur (session présente) ; les deux autres n'ont pas d'appelant | Oui |
| `/api/marketplace/search-by-photo` | Inchangée (Redis, 10 par minute) | Même lecture du 429, message dédié dans les 8 langues | Oui |

**La compression ne contourne aucune protection.**
- Les limites comptent des **requêtes**, pas des octets. Une photo compressée reste une requête.
- La déduplication côté client **réduit** le nombre de requêtes ; elle ne contourne rien.
- Un script qui appelle la route directement ignore de toute façon le frontend : c'est bien le serveur qui protège.

**Bug latent corrigé au passage.** Vercel refuse tout corps de requête au-delà de 4,5 Mo (erreur 413 `FUNCTION_PAYLOAD_TOO_LARGE`). L'agent acceptait des fichiers jusqu'à 5 Mo envoyés bruts, donc une photo entre 4,5 et 5 Mo échouait. L'envoi compressé pèse désormais environ 115 Ko.

**Expérience en cas d'erreur.** Aucun code brut n'est jamais affiché (avant : `rate_limit` pouvait apparaître tel quel). La photo reste en place pour réessayer, et chaque message propose la recherche texte.
- Délai d'attente côté client : 25 s (la route peut aller jusqu'à 60 s).
- Réponse non JSON (413, 504…) : message lisible, sans plantage.
- Lecture centralisée dans `lib/ai/ai-response-outcome.ts`, testée.

### Contrat proposé à B, que le frontend sait déjà lire
1. **Budget journalier atteint** : réponse `503 { error: "ai_budget_exhausted" }`. L'interface affiche « la recherche par photo fait une pause pour aujourd'hui » et oriente vers la recherche texte. Aucun appel au modèle n'est fait.
2. **Quota anonyme** sur 24 h, en plus de la limite par minute de #53. Proposition : 5 analyses par jour par visiteur anonyme, 30 pour un compte connecté (clé `user:<id>`). Le 429 porte alors `signInRaisesLimit: true`, et seulement dans ce cas l'interface invite à se connecter. Aujourd'hui, se connecter ne relève pas la limite de #53, qui est par IP pour tous : l'interface ne fait donc pas cette promesse.
3. **Cache serveur par empreinte** SHA-256 de l'image reçue, valable 24 h, qui renvoie les mêmes mots-clés. Il complète la déduplication par visite faite côté client et couvre les captures d'écran identiques entre visiteurs.
4. **Limite #53 en mémoire** (`rateLimitResponse`) : sur Vercel, chaque instance a son propre compteur. `rateLimitResponseAsync` (Redis), déjà utilisé par `search-by-photo`, rend la limite réelle quand plusieurs instances tournent.

## 6. Ajouts côté frontend (#54, deuxième commit)
- `lib/ai/vision-request.client.ts` : une photo n'est payée qu'une fois par visite. Les requêtes en cours sont partagées (double tap) et les derniers résultats réussis sont gardés en mémoire de l'onglet (8 au plus). Les échecs ne sont pas mémorisés.
- `lib/ai/ai-response-outcome.ts` : une seule interprétation des réponses IA (succès, quota, budget, trop lourd, illisible, indisponible), avec des messages qui proposent toujours la recherche texte.
- Branchés sur l'agent (`AgentChat`) et sur la caméra de la barre de recherche (`PhotoSearchButton`, messages en 8 langues).
