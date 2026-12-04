# R1 — contrôle en lecture seule des comptes exposés (sans partager de secret)

But : connaître l'état réel des 9 comptes dont les mots de passe ont été publiés dans ce dépôt public, **sans rien
modifier** et **sans que l'URL de la base ne quitte la console ou la machine du propriétaire**.

## Méthode recommandée : console Neon (aucun secret ne circule)

1. Se connecter à la console Neon, projet `affisell`, branche **production**, base `neondb`, ouvrir **SQL Editor**.
2. Coller le contenu de `scripts/sql/r1-account-exposure-status.single.sql` (une seule requête `SELECT`).
3. **Avant d'exécuter**, ajouter en première ligne `BEGIN READ ONLY;` et en dernière ligne `ROLLBACK;`. Si l'éditeur
   refuse plusieurs instructions, exécuter la requête seule : c'est un `SELECT`, il n'écrit rien.
4. Exécuter. Résultat : 9 lignes (une par compte) avec rôle, mot de passe présent, verrou, liaisons OAuth, jetons de
   réinitialisation valides, jetons d'extension et clés IA actifs, date de dernière utilisation, et les admins ouverts.
5. Exporter le résultat (CSV) ou en faire une capture. Il ne contient **aucun hash, jeton ou clé** : il peut être
   partagé tel quel et copié dans `docs/OPERATIONS-LOG-2026-11.md`.

Pourquoi c'est la plus sûre : l'URL et le mot de passe de la base restent dans Neon ; personne ne les copie, ni dans un
terminal, ni dans une conversation.

## Variante : machine du propriétaire (psql)

À utiliser seulement si la console n'est pas disponible. L'URL est lue depuis le gestionnaire de mots de passe ou
`.env.local`, **jamais collée dans une conversation** :

```bash
PGOPTIONS='-c default_transaction_read_only=on' psql "$DATABASE_URL" -X -A -F ' | ' \
  -f scripts/sql/r1-account-exposure-status.sql
```

`default_transaction_read_only=on` est appliqué par le serveur : toute écriture est refusée. Le fichier s'exécute en
plus dans `BEGIN TRANSACTION READ ONLY … ROLLBACK`.

## Lecture du résultat

| Colonne | Ce qu'elle déclenche |
|---|---|
| `exists = f` | compte absent : rien à faire |
| `locked = f` et `hasPassword = t` | à verrouiller (`scripts/account-access.ts lock`) |
| `oauthLinks` non vide | le verrou seul ne suffisait pas avant #14 ; #14 refuse désormais la connexion OAuth d'un compte verrouillé |
| `liveResetTokens > 0` | un lien de réinitialisation est valide : #14 l'invalide pour un compte verrouillé |
| `activeExtensionTokens` / `activeAiKeys > 0` | accès indépendant du mot de passe : révocation à prévoir (`revokedAt`), sur autorisation |
| `openAdmins` | doit rester ≥ 1 après tout verrouillage ; créer d'abord un admin nominatif si `admin@affisell.io` est le seul |

Les deux fichiers SQL sont vérifiés par `lib/__tests__/r1-account-exposure-sql.test.ts` (aucune écriture, aucune valeur
secrète sélectionnée) et ont été exécutés le 30/11/2026 sur une copie locale du schéma (PostgreSQL 16) : 9 lignes, et une
écriture tentée dans la même session est refusée.
