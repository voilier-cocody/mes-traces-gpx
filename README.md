# mes-traces-gpx

Dépôt du blog de voyage en voilier **« Le voyage de Cocody »** (https://voilier-cocody.blogspot.com) :
la carte interactive (Leaflet + traces GPX) affichée sur le blog, les données JSON qu'elle
consomme, et les pipelines GitHub Actions qui les mettent à jour automatiquement.

## Structure du dépôt

| Élément | Rôle |
|---|---|
| `carte/` | Widget carte à copier dans un gadget HTML/JavaScript Blogger (voir ci-dessous) |
| `*.gpx` (racine) | Traces GPX du voilier, une par année. La carte ne charge **que** les `.gpx` à la racine (d'où le routage en sous-dossier) |
| `position.json` | Dernière position connue du voilier (lat/lon/date/source), mise à jour par AIS |
| `meteo.json` | Météo courante + prévisions 7 jours (Open-Meteo), rafraîchie 4 fois/jour |
| `alertes.json` | Dangers météo/itinéraire détectés sur 24 h (vent fort, houle, route vers la terre…) |
| `articles.json` | Table de correspondance dates → articles du blog (titre, début, fin, URL) |
| `destination.json` | Waypoint d'arrivée courant pour le routage (nom, lat/lon, rayon d'arrivée…) |
| `polaire.json` | Polaire du voilier (vitesses selon TWA et force de vent) |
| `routage.json` | Résultat du routage simulé (mis à jour, actif ou non) |
| `routage/` | Données **privées** du routage : `routage.gpx` (trajectoire simulée) et `masque-terre.json` (grille rasterisée des terres) |
| `theme-blogger-corrige.xml` | Thème Blogger du blog, à importer via Thème → Personnaliser → Modifier le code HTML |
| `outils/` | Scripts manuels (migration d'articles, construction du masque de terre) |
| `.github/workflows/`, `.github/scripts/` | Pipelines automatisées (voir ci-dessous) |

## La carte (`carte/`)

- `carte.js` : toute la logique (Leaflet, traces GPX, lecteur d'articles, mode écran partagé).
- `carte.css` : styles du widget, dont la barre de redimensionnement du mode split.
- `test-local.html` : page de test local en pleine page.

**Prérequis** : charger avant `carte.js` les bibliothèques Leaflet, `leaflet-gpx` et
`leaflet.fullscreen` (CDN ou fichiers locaux).

**Variables optionnelles** définies dans le gadget avant `carte.js` :
`myLat`, `myLng`, `myZoom`, `myLayers` (centre/zoom/calques initiaux de la carte).

**Test local** : servir le dépôt par HTTP (les `fetch` ne fonctionnent pas en `file://`) :

```bash
python3 -m http.server 8000
# puis ouvrir http://localhost:8000/carte/test-local.html
```

La page de test charge les vraies données du dépôt (JSON en `raw.githubusercontent.com`)
et les bibliothèques Leaflet depuis un CDN : prévoir une connexion Internet.

## Pipelines GitHub Actions

| Workflow | Déclenchement | Écrit |
|---|---|---|
| `ais.yml` | toutes les 6 h + manuel | `position.json` (position AIS du voilier via VesselAPI, MMSI 227620210) |
| `meteo.yml` | toutes les 6 h + manuel | `meteo.json` (Open-Meteo), `routage.json` + `routage/routage.gpx` (routage A* avec la polaire et le masque de terre), `alertes.json` + e-mail d'alerte (Resend) |

**Secrets requis** (Settings → Secrets and variables → Actions) :
`VESSELAPI_KEY`, `RESEND_API_KEY`, `ALERT_EMAIL`.

Les workflows publient les données dans des PR automatiques (`automation/meteo` et
`automation/ais`) au lieu de pousser directement sur `main`. Une PR existante est réutilisée et
le merge automatique est demandé lorsque le ruleset l'autorise ; sinon, la PR reste ouverte pour
une fusion manuelle. Le `GITHUB_TOKEN` natif utilise les permissions `contents: write` et
`pull-requests: write` ; aucun PAT de push n'est nécessaire. Les runs successifs ajoutent des
commits sans force-push. Dans **Settings → Actions → General**, il faut autoriser **Allow GitHub
Actions to create pull requests**. Pour une autonomie complète, **Allow auto-merge** doit aussi
être activé dans les réglages des PR et autorisé par le ruleset.

Les scripts `meteo.js`, `vent.js` et `mer.js` réutilisent un cache de moins de 6 h lorsque la
position, le modèle, la bbox et les horaires sont compatibles, ce qui évite les appels Open-Meteo
inutiles. Une donnée périmée ou incompatible n’est pas silencieusement acceptée : le script tente
un rafraîchissement et échoue explicitement si l’API est indisponible. Le routeur enregistre
séparément `runId`, `vent_run_id`, `mer_run_id`, leurs dates et `donnees_en_cache` ; le GPX porte
`donnees_run_id` pour que `gps-app` affiche la grille effectivement utilisée. Le vent dispose d’un
repli API ; la mer exige une grille 2D valide couvrant toute la zone A* avec sa marge de 2°, sans
repli sur la ligne directe. Chaque réponse est associée à sa
coordonnée demandée pour éviter les doublons dus au snapping Open-Meteo. Les valeurs `null`
explicitement terrestres sont extrapolées au plus proche voisin fini et comptées dans
`land_cells_extrapolated`. Un null en mer ou une réponse absente reste bloquant. Les vagues et la
houle sont interpolées aux coordonnées et à l'heure réelles de chaque point, y compris pour les
dangers sur route et la
prévision d'arrivée. Les rafales sont les valeurs `wind_gusts_10m` d'Open-Meteo,
et non une estimation à partir de la vitesse du vent.

La position de départ est considérée comme périmée après 6 h par défaut (variable
`POSITION_MAX_AGE_MIN`). Les simulations s’arrêtent à la fin des prévisions : les champs
`route_complete`, `horizon_atteint` et `horizon_prevision`, ainsi que les métadonnées GPX
correspondantes, rendent cette limite explicite. Une position ou un routage indéterminé
empêche les notifications de danger ou de fin basées sur des données non fiables.

### Algorithme de routage

Le routeur utilise une recherche **A\* spatio-temporelle** dont l’état contient la cellule
spatiale, le pas de temps et l’amure. Le coût additionne les heures de navigation et une pénalité
de 0,08 h par virement ; l’heuristique est la distance restante divisée par la vitesse maximale de
la polaire. Les segments sont validés contre le masque de terre, y compris l’approche finale.
Si aucune route sûre ne rejoint la destination dans l’horizon, le calcul échoue explicitement au
lieu d’utiliser un repli glouton. L’ETA correspond à l’entrée dans le rayon d’arrivée ; le GPX
conserve ce point puis ajoute la destination pour l’affichage.

Chaque calcul publie deux résultats avec les mêmes prévisions : `routage-<modèle>` conserve le
diagnostic optimal, même dangereux, et `routage-evitement-<modèle>` interdit les seuils rouges
(vent 25 nd, rafales 30 nd, vagues et houle 2 m). En évitement, ces contraintes sont vérifiées
dans l’A* au départ, à chaque point candidat à son horaire et à la destination à l’ETA. Si la
route classique est déjà sans danger, elle est réutilisée ; sinon un second A* recherche une
alternative. Aucun repli dangereux n’est produit : si aucune route sûre n’existe, le JSON et le
GPX d’évitement sont explicitement inactifs sans bloquer la publication du classique. Les alertes
distinguent les deux routes et signalent aussi l’absence d’alternative sûre.

Pour les scénarios de développement dont le départ ou la destination est sur le masque de terre,
les exceptions signalées dans les logs concernent le premier segment, la traversée de la marge
côtière de départ et le segment final dans le rayon d’arrivée. Hors de ces zones, les contraintes
restent appliquées.

Pour une destination en mer située dans la marge côtière, l’approche dans le rayon d’arrivée
utilise une marge de 0 mn afin de ne pas rendre l’arrivée impossible ; le contact avec la terre
reste interdit. Ce cas est journalisé et exposé dans `marge_approche_mn`. Hors de cette zone, la
marge configurée reste inchangée. Les tests `tests/routage-astar.test.js` couvrent l’optimalité
simple, le près, les obstacles et ces exceptions. Les tests `tests/mer.test.js` couvrent la grille
marine, son interpolation spatio-temporelle et la détection de danger hors de la ligne directe.

## Tests

Avec Node.js 22 :

```bash
node --test tests/*.test.js
```

## Outils manuels (`outils/`)

- `transform_blogspot.py` : migre un article Blogspot ancien vers le format du blog
  (`python3 outils/transform_blogspot.py article.html -o propre.html`).
- `build_masque_raster.js` : régénère `routage/masque-terre.json` à partir du GeoJSON
  Natural Earth 10m (`node outils/build_masque_raster.js <ne_10m_land.geojson>`).

## Données privées

`routage/routage.gpx` et `routage/masque-terre.json` restent dans le dépôt mais ne sont
pas chargés par la carte publique (elle ne liste que les `.gpx` à la racine).
