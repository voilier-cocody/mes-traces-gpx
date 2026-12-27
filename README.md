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
| `meteo.json` | Météo courante + prévisions 96 h (NOAA NOMADS GFS/GFS-Wave), cycles 4 fois/jour |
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
| `meteo.yml` | toutes les 6 h + manuel | ECMWF Open-Meteo nominal ou secours NOAA GFS : `meteo.json`, grilles vent/mer du modèle actif, routages classique/évitement, `alertes.json` + e-mail d'alerte (Resend) |

**Secrets requis** (Settings → Secrets and variables → Actions) :
`VESSELAPI_KEY`, `RESEND_API_KEY`, `ALERT_EMAIL`.

Les workflows publient les données dans des PR automatiques (`automation/meteo` et
`automation/ais`) au lieu de pousser directement sur `main`. Une PR existante est réutilisée et le
script tente d’abord un **merge immédiat**. Si le ruleset le refuse, il demande l’auto-merge en repli ;
si les deux sont refusés, la PR reste ouverte avec un avertissement explicite. Le `GITHUB_TOKEN` natif
utilise les permissions `contents: write` et `pull-requests: write` ; aucun PAT de push n'est nécessaire.
Les runs successifs ajoutent des commits sans force-push. Dans **Settings → Actions → General**, il faut
autoriser **Allow GitHub Actions to create pull requests**. Pour une autonomie complète, le ruleset doit
autoriser le merge par le `GITHUB_TOKEN` ; **Allow auto-merge** reste nécessaire uniquement pour le repli.

La planification de `meteo.yml` est pilotée par la variable Actions `AUTOMATE_METEO`. Absente ou
différente de `false`, elle laisse l’automate actif ; à `false`, le job planifié est ignoré. Les
`workflow_dispatch` manuels restent toujours autorisés. Le front gère cette variable avec l’API Actions
et un PAT fine-grained disposant des permissions **Variables: Read and write** sur le dépôt. Le PAT doit
aussi conserver **Actions: Read and write** pour le déclenchement manuel et **Contents: Read and write**
pour les autres fonctions du front.

### Sources météo et secours NOAA

Le workflow tente d’abord **ECMWF via Open-Meteo** : `ecmwf_ifs025` pour le vent et
`ecmwf_wam025` pour la vague totale. `previsions.js` exécute toute la chaîne dans un répertoire
temporaire isolé. Si une étape de données échoue, il abandonne ces fichiers partiels et
exécute la chaîne NOAA GFS dans un second répertoire. Une absence de route sûre calculée avec
ECMWF ne déclenche pas ce secours. Un routage ne mélange jamais les deux fournisseurs. Si les
deux chaînes échouent, aucun nouveau fichier actif ni nouvelle alerte n’est publié.

`meteo.json` décrit uniquement la source active avec `modele_actif`, `modeles_disponibles`,
`source` et `secours`. Les produits Open-Meteo utilisent des fichiers dédiés
(`vent-ecmwf_ifs025.json`, `mer-ecmwf_ifs025.json`, `meteo-ecmwf_ifs025.json` et routages
ECMWF) ; le secours publie les fichiers NOAA GFS existants. Le front et les e-mails signalent
explicitement un secours NOAA. L’attribution Open-Meteo et ECMWF reste requise.

ECMWF WAM est utilisé en **vague totale uniquement** (`MODE_MER=total`) : la grille contient
`mode_mer: "total"`, `wave_height`, `wave_direction` et, si disponible, `wave_period`. Les
partitions vent/houle ne sont ni demandées ni fabriquées. Dans le GPX, les extensions existantes
`vagues_m`, `dir_vagues_deg` et `periode_vagues_s` portent les valeurs totales, `mode_mer` vaut
`total` et les extensions de houle sont omises. Le front affiche « Vague totale ». Le seuil de
danger de 2 m s’applique une seule fois à cette hauteur totale ; les anciens fichiers sans
`mode_mer` conservent le fonctionnement par partitions.

Lorsque les masques WAM et Natural Earth diffèrent sur une cellule côtière, un `null` n’est
extrapolé en mode total que s’il est persistant sur **toutes les variables core et tous les
horaires** et si une terre connue est adjacente. Ces cellules sont comptées dans
`coastal_cells_extrapolated` et leurs indices dans `coastal_cells`. Un null intermittent, une
réponse absente ou un null sans terre adjacente reste bloquant ; le fonctionnement NOAA et des
grilles par partitions est inchangé.

### Secours NOAA NOMADS

Le secours utilise `noaa.js` et l’outil système `wgrib2`, sans dépendance npm. Il compile la
version épinglée `wgrib2 3.8.0`, puis met le binaire en cache GitHub Actions. Les
cycles GFS et GFS-Wave sont `00/06/12/18 UTC`. Le cycle cible tient compte d’un délai de publication de 5 h par
défaut (`NOAA_CYCLE_DELAY_H`). Le cache est indexé par `cycle_id`, `cycle_debut`, `forecast_hours`
et `cycle_step_h` : s’il couvre la route avec sa marge de 2° à horizon identique et s’il est au moins
aussi récent que le cycle cible, **aucun appel NOMADS n’est fait**. Sinon, seuls les petits index de la dernière échéance sont interrogés. Un
cycle pas encore complet conserve le cache valide ; un nouveau cycle complet est téléchargé une
seule fois. Les erreurs réseau, HTTP 429 et 5xx sont réessayées jusqu’à **6 tentatives au total**,
avec un backoff exponentiel plafonné à 30 s et la prise en compte de `Retry-After`. Les erreurs
HTTP 400 et 404 ne sont pas réessayées.

Le prototype limite les téléchargements à 17 échéances vent et 17 échéances mer, toutes les 6 h
sur 96 h. Les filtres NOMADS ne sélectionnent que les variables et la bbox nécessaires, puis
`wgrib2` produit du CSV. Les séries sont interpolées à 97 horaires ; les directions utilisent une
interpolation angulaire. Le vent `UGRD/VGRD/GUST` et les rafales sont convertis de m/s en nœuds.
Les partitions directes `WVHGT/WVDIR` et `SWELL:1`/`SWDIR:1` sont prioritaires. Lorsqu’une seule
paire manque sur une cellule marine, l’autre partition et le total `HTSGW/DIRPW` permettent une
estimation : vent `sqrt(max(HTSGW² − SWELL², 0))`, houle `sqrt(max(HTSGW² − WVHGT², 0))`, avec la
direction `DIRPW`. Les compteurs `wind_wave_cells_estimated` et `swell_cells_estimated`, ainsi que les
méthodes associées, rendent ces estimations visibles. Pour une double absence intermittente avec un
total disponible, le ratio d’énergie de l’échéance valide la plus proche dans la même cellule répartit
le total courant entre les deux partitions, avec `DIRPW` comme direction ; `partition_ratio_cells_estimated`
et `partition_ratio_estimation_method` exposent ce cas. Une double absence sans source valide ou une
partition partielle reste bloquante. Les cellules dont toutes ces variables sont absentes à **toutes**
les échéances sont traitées comme terre NOAA : leurs indices sont publiés dans `noaa_land_cells`, leur nombre dans
`noaa_land_cells_count`, et ce masque est combiné à celui de l’A*. Une grille non régulière ou un GRIB
invalide bloque également la publication. Les valeurs terrestres absentes peuvent être extrapolées
avec le masque combiné et comptées dans `land_cells_extrapolated`.

Un cycle NOAA reste utilisable au maximum 12 h, et seulement si ses horaires couvrent l’instant
courant. Au-delà, le workflow échoue explicitement. Lorsque NOAA est actif, ses fichiers ne
déclenchent **aucun repli Open-Meteo**, ni dans le routeur ni dans `gps-app`. Seule la source
active est publiée dans `modeles_disponibles` ; la carte et les alertes ignorent les anciens
fichiers de l’autre fournisseur. Le prototype ne traverse pas le dateline et laisse
`sea_surface_temperature_c` à `null`.

Le routeur enregistre séparément `runId`, `vent_run_id`, `mer_run_id`, leurs dates et
`donnees_en_cache` ; le GPX porte `donnees_run_id` pour que `gps-app` affiche la grille effectivement
utilisée. Les vagues et la houle sont interpolées aux coordonnées et à l’heure réelles de chaque
point, y compris pour les dangers sur route et la prévision d’arrivée.

Les périodes sont exprimées en secondes : NOAA fournit `WVPER:surface` pour les vagues de vent et
`SWPER:1 in sequence` pour la première partition de houle ; Open-Meteo utilise
`wind_wave_period` et `swell_wave_period` en mode partitions, ou `wave_period` en mode total.
Les grilles exposent ces mêmes noms, `meteo.json` utilise `wave_period_s` et `swell_period_s`,
et le GPX ajoute les extensions optionnelles
`<rtx:periode_vagues_s>` et `<rtx:periode_houle_s>`. Les valeurs de période absentes restent `null`
et les extensions correspondantes sont omises du GPX, sans invalider les hauteurs et directions ni
empêcher la lecture des anciens caches et GPX. Les valeurs valides d’une série partielle sont conservées.

Les scripts `meteo.js`, `vent.js` et `mer.js` produisent la chaîne Open-Meteo nominale avec des
caches dédiés au modèle. Leur cache de 6 h et leurs replis API ne s’appliquent pas aux fichiers
marqués NOAA.

La position de départ est considérée comme périmée après 6 h par défaut (variable
`POSITION_MAX_AGE_MIN`). Les simulations s’arrêtent à la fin des prévisions : les champs
`route_complete`, `horizon_atteint` et `horizon_prevision`, ainsi que les métadonnées GPX
correspondantes, rendent cette limite explicite. Une position ou un routage indéterminé
empêche les notifications de danger ou de fin basées sur des données non fiables.

### Algorithme de routage

Le routeur utilise une recherche **A\* spatio-temporelle** dont l’état contient la cellule
spatiale, le pas de temps, l’amure et le secteur de cap. Le coût additionne les heures de navigation,
une pénalité de 0,08 h par virement et une pénalité de rotation proportionnelle à l’angle (1 h pour
180°) ; l’heuristique est la distance restante divisée par la vitesse maximale de la polaire. Pour
l’évitement, une rotation de plus de 90° qui augmente la distance restante au but est refusée afin de
privilégier une trajectoire lisse sans aller-retour, même si cela peut allonger l’ETA. Une
action d’attente permet de laisser passer un danger **uniquement sur le point de départ**, y compris
plusieurs heures consécutives tant que `s = 0` ; elle est interdite après le premier déplacement et au
départ sur terre, évitant les arrêts intermédiaires et les allers-retours artificiels. Elle est
publiée dans le GPX par `<rtx:attente>1</rtx:attente>`. Les segments sont validés contre le masque
de terre tous les 0,5 mn, y compris l’approche finale. Les candidats hors de la grille de prévisions
marine sont ignorés sans interrompre les autres recherches. La recherche est limitée à 2 millions
d’itérations, configurable avec `ISOCHRONE_MAX_ITERATIONS`. Si cette limite est atteinte, le résultat
inactif porte `erreur: "limite_iterations"` et indique que l’existence d’une route sûre reste
indéterminée ; `aucune_route_sure` est réservé à un espace de recherche entièrement exploré.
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
distinguent les deux routes et signalent aussi l’absence d’alternative sûre ou une limite de recherche.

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

Les tests `noaa.test.js` et `noaa-integration.test.js` simulent NOMADS et `wgrib2` : ils vérifient
les cycles, les téléchargements, le cache et les conversions sans appel réel. Les tests
`previsions.test.js` simulent le succès ECMWF, le secours NOAA, le double échec et les promotions
incomplètes, sans exécuter les scripts météo réels. Le workflow installe
le vrai binaire `wgrib2` pour la validation d’exécution sur GitHub Actions.

## Outils manuels (`outils/`)

- `transform_blogspot.py` : migre un article Blogspot ancien vers le format du blog
  (`python3 outils/transform_blogspot.py article.html -o propre.html`).
- `build_masque_raster.js` : régénère `routage/masque-terre.json` à partir du GeoJSON
  Natural Earth 10m (`node outils/build_masque_raster.js <ne_10m_land.geojson>`).

## Données privées

`routage/routage.gpx` et `routage/masque-terre.json` restent dans le dépôt mais ne sont
pas chargés par la carte publique (elle ne liste que les `.gpx` à la racine).
