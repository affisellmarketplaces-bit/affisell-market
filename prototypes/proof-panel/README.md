# Prototype isolé — panneau de preuve (Session C)

**Données 100 % simulées. Rien n'est branché dans l'application.** Aucune lecture de base, aucun appel réseau.

- `proof-stats.mjs` : noyau de calcul pur.
  - Kaplan-Meier avec censure à droite, quantiles, intervalle bootstrap ;
  - règle de précision de la fourchette ;
  - postérieure bêta et intervalle de Wilson ;
  - calibration (test binomial exact) ;
  - déclaration comparée à la mesure ;
  - niveaux de provenance des médias ;
  - 5 scénarios simulés à graine fixe.
- `proof-stats.test.ts` : 23 tests (Vitest), qui tournent dans la CI du dépôt.
- `template.html` + `build.mjs` : page interactive autonome. Lancer `node prototypes/proof-panel/build.mjs`, puis ouvrir `prototypes/proof-panel/dist/index.html`.

Seuils (`DELIVERY_RULE`, `RATE_RULE`, `CALIBRATION_RULE`) : **propositions expérimentales**, pas des règles validées. Méthode, biais et limites : `docs/design/PROOF-PANEL-METHOD-2026-12.md`.
