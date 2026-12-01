# Transition carte → fiche produit : la photo voyage

Session C, 01/12/2026. Branche `perf/session-c-card-to-pdp`, empilée sur #62 (#52 → #56 → #62). Rien n'est fusionné ni déployé.

## Principe
- **Une seule photo, du début à la fin.** La photo de la carte et la photo principale de la fiche portent le même nom de transition (`product-photo-<id de l'annonce>`), grâce au `<ViewTransition>` de React (`components/product/product-photo-transition.tsx`). Le navigateur fait glisser l'une vers l'autre.
- **Rien d'autre ne bouge.** Le reste de la page change instantanément : `::view-transition-old/new(root) { animation: none }`. Il n'y a ni fondu de la page entière ni travail graphique en plus.
- **La photo en route est déjà chargée.**
  - Au clic, la carte transmet à la fiche la photo qu'elle affiche (déclinaison 640 px, déjà décodée), en mémoire de l'onglet, pendant 10 s, pour cette fiche seulement.
  - La fiche affiche cette photo tout de suite, puis la photo pleine taille dès qu'elle est chargée.
  - Résultat : pas de cadre vide pendant l'animation, ni d'écran blanc sur la photo.
  - **Une visite directe ne télécharge rien de plus** : sans photo transmise, la fiche reste exactement comme avant.
- **Pas d'animation en double.** Quand on arrive depuis une carte, la colonne photo de la fiche saute son petit glissement d'entrée (framer-motion) : la photo est déjà à sa place.
- **Mobile** : seule la diapositive visible porte le nom de transition (un seul élément par nom). **Ordinateur** : le cadre de la photo principale. Le cadre masqué selon la taille d'écran (`display: none`) n'est pas capturé.

## Quand l'animation a lieu, et quand elle n'a pas lieu
Mesuré sur un vrai build de production Next 16.2.6 :
- **La fiche complète a été préchargée à l'intention (#56)** — carte regardée, souris posée, focus. Next affiche la vraie page d'un coup, et React lance la transition : la photo voyage.
- **Toucher immédiat, sans préchargement.** Next affiche d'abord le squelette `loading.tsx`, React ne lance pas de transition, et la navigation est **identique à aujourd'hui**. Il n'y a ni animation, ni flash supplémentaire.
- **Mouvement réduit (`prefers-reduced-motion`), Data Saver, appareil modeste (2 cœurs ou moins, ou 2 Go de mémoire ou moins).** Le partage est désactivé (`share="none"`) : React ne lance aucune transition (mesuré), et la photo est simplement là. En plus, une règle CSS de sécurité annule toute animation de transition quand le mouvement est réduit.
- **Navigateur sans l'API** : la navigation est normale.
- **Aucun drapeau expérimental.** Dans cette version de Next, React pilote la transition seul (mesuré avec et sans `experimental.viewTransition`) ; `next.config.ts` n'est pas modifié.

## Mesures (mobile, 4G lente, CPU ×4, médiane de 5 passages)

| Toucher une carte → contenu de la fiche | Sans `ViewTransition` | Avec la photo qui voyage |
| --- | --- | --- |
| Fiche préchargée à l'intention | 109 ms | **170–185 ms**, animation terminée à environ 400 ms |
| Toucher immédiat (squelette d'abord) | 877 ms | 874–892 ms (pas de transition, identique) |
| Partage désactivé (mouvement réduit, appareil modeste) | — | 105–116 ms (pas de transition, identique) |

Aucune tâche longue (> 50 ms) mesurée pendant la transition.

**Lecture honnête.**
- **Le coût réel** : quand la photo voyage, le contenu apparaît 60 à 75 ms plus tard. Le navigateur capture l'écran de départ avant d'appliquer la nouvelle page. C'est le prix de la continuité ; il reste sous le seuil de perception d'une réponse « immédiate ».
- **Sans préchargement et pour les personnes à mouvement réduit**, il n'y a aucun coût.

Données : `bench-2026-12-01/card-to-pdp-transition.json` ; scripts : `bench-2026-12-01/harness/`.

## Ce qui reste à vérifier sur Preview
- Le rendu réel de l'animation sur iOS Safari et Android Chrome. Le banc est un Chromium sans écran : il prouve que la transition est lancée et mesure ses temps, pas son aspect.
- Le retour arrière : la photo devrait revenir de la fiche vers la carte. Ce n'est pas mesuré.
- Une même annonce affichée deux fois sur une page (par exemple vitrine et grille) : deux éléments portent alors le même nom, et le navigateur abandonne l'animation. La navigation, elle, reste normale.
