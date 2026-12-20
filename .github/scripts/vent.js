// vent.js — calcule la grille de vent (séries horaires U/V et rafales) pour les particules
// de la carte de routage (gps-app/routage.html) et l'écrit dans vent.json.
// Lancé par le workflow meteo.yml avant routage.js : les particules utilisent
// ainsi les MÊMES prévisions Open-Meteo que le routage (même run, même heures).
const fs = require("fs");
const path = require("path");
const { grilleVentValide } = require("./routage.js");

const REPO = path.join(__dirname, "../../");
const positionFile = path.join(REPO, "position.json");
const MODELE = process.env.MODELE_METEO || "gfs_seamless"; // modèle Open-Meteo (passé par meteo.yml)
const routageFile = path.join(REPO, `routage-${MODELE}.json`);
const ventFile = path.join(REPO, `vent-${MODELE}.json`);

// Grille vent : on tente d'abord un pas de 0,25° ; si Open-Meteo répond 429
// (rate limit, volume de points x heures), on retombe sur 0,5°.
// Modèle épinglé : ICON-EU (dwd_icon_eu, ~7 km sur l'Europe).
// Zone = bbox de la route (tous les points du GPX) + 1° de marge de chaque
// côté, arrondie aux multiples du pas (évite aussi que les coordonnées
// demandées soient snappées par Open-Meteo).
const PAS_HAUTE_RES = 0.25;
const PAS_REPLI = 0.5;
const MARGE_DEG = 2;
// 4 jours : au-delà, le volume points x heures x variables d'une requête
// dépasse la limite d'Open-Meteo (HTTP 400). Un routage dépasse rarement 4 jours.
const FORECAST_DAYS = 4;

function lireJson(f) {
  try { return JSON.parse(fs.readFileSync(f, "utf-8")); } catch (e) { return null; }
}

// Bbox brute de la route.
// Source prioritaire : la LIGNE DIRECTE position -> destination (stable entre les
// runs, contrairement au GPX du run précédent dont les contournements ont pu
// changer) ; la marge MARGE_DEG couvre justement ces contournements. Sinon GPX du
// même modèle, sinon union des routage-*.gpx, sinon position seule.
function bboxRouteBrute() {
  const pos = lireJson(positionFile);
  const dest = lireJson(path.join(REPO, "destination.json"));
  if (pos && typeof pos.latitude === "number" && typeof pos.longitude === "number") {
    if (dest && dest.active === true && typeof dest.latitude === "number" && typeof dest.longitude === "number") {
      return {
        minLat: Math.min(pos.latitude, dest.latitude),
        maxLat: Math.max(pos.latitude, dest.latitude),
        minLon: Math.min(pos.longitude, dest.longitude),
        maxLon: Math.max(pos.longitude, dest.longitude),
      };
    }
    return { minLat: pos.latitude, maxLat: pos.latitude, minLon: pos.longitude, maxLon: pos.longitude };
  }
  const dirRoutage = path.join(REPO, "routage");
  const gpxPerso = path.join(dirRoutage, `routage-${MODELE}.gpx`);
  const gpxFiles = fs.existsSync(gpxPerso)
    ? [gpxPerso]
    : (fs.existsSync(dirRoutage)
        ? fs.readdirSync(dirRoutage).filter((f) => /^routage-.*\.gpx$/.test(f)).sort().map((f) => path.join(dirRoutage, f))
        : []);
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity, nbPts = 0;
  for (const gpxFile of gpxFiles) {
    const xml = fs.readFileSync(gpxFile, "utf-8");
    const pts = [...xml.matchAll(/<trkpt lat="([-\d.]+)" lon="([-\d.]+)"/g)]
      .map((m) => ({ lat: +m[1], lon: +m[2] }));
    for (const p of pts) {
      nbPts++;
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
    }
  }
  if (nbPts) return { minLat, maxLat, minLon, maxLon };
  const dirRepo = fs.readdirSync(REPO).filter((f) => /^routage-.*\.json$/.test(f)).sort();
  for (const f of dirRepo) {
    const r = lireJson(path.join(REPO, f));
    if (r && r.depuis && r.destination) {
      return {
        minLat: Math.min(r.depuis.latitude, r.destination.latitude),
        maxLat: Math.max(r.depuis.latitude, r.destination.latitude),
        minLon: Math.min(r.depuis.longitude, r.destination.longitude),
        maxLon: Math.max(r.depuis.longitude, r.destination.longitude),
      };
    }
  }
  const p = lireJson(positionFile);
  if (p && typeof p.latitude === "number") {
    return { minLat: p.latitude, maxLat: p.latitude, minLon: p.longitude, maxLon: p.longitude };
  }
  return null;
}

function arrondirBbox(b, pas) {
  const f = (v) => Math.floor((v - MARGE_DEG) / pas) * pas;
  const c = (v) => Math.ceil((v + MARGE_DEG) / pas) * pas;
  return { latMin: f(b.minLat), latMax: c(b.maxLat), lonMin: f(b.minLon), lonMax: c(b.maxLon) };
}

function grilleDepuisBbox(bbox, pas) {
  const lats = [], lons = [];
  for (let la = bbox.latMin; la <= bbox.latMax + 1e-9; la += pas) lats.push(Number(la.toFixed(3)));
  for (let lo = bbox.lonMin; lo <= bbox.lonMax + 1e-9; lo += pas) lons.push(Number(lo.toFixed(3)));
  return { lats, lons };
}

function indexLePlusProche(arr, v) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < arr.length; i++) {
    const d = Math.abs(arr[i] - v);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

// Construit la grille U/V à partir de la réponse multi-points Open-Meteo,
// sur les coordonnées DEMANDÉES (lats/lons croissants). Open-Meteo arrondit les
// coordonnées renvoyées à sa grille modèle : on mappe au plus proche voisin.
// j = 0 au NORD, i = 0 à l'OUEST (convention du plugin leaflet-velocity).
function construireGrille(reponses, lats, lons, pas) {
  const nx = lons.length, ny = lats.length;
  const lo1 = lons[0], lo2 = lons[nx - 1];
  const la1 = lats[ny - 1], la2 = lats[0];

  const avecHoraires = reponses.find((r) => r && r.hourly && Array.isArray(r.hourly.time) && Array.isArray(r.hourly.wind_speed_10m) && Array.isArray(r.hourly.wind_gusts_10m));
  if (!avecHoraires) return null;
  const times = avecHoraires.hourly.time;

  const serieU = [], serieV = [], serieG = [];
  for (let h = 0; h < times.length; h++) {
    serieU.push(new Array(nx * ny).fill(NaN));
    serieV.push(new Array(nx * ny).fill(NaN));
    serieG.push(new Array(nx * ny).fill(NaN));
  }
  reponses.forEach((r) => {
    if (!r || !r.hourly || !Array.isArray(r.hourly.wind_speed_10m)) return;
    const j = lats.length - 1 - indexLePlusProche(lats, r.latitude);
    const i = indexLePlusProche(lons, r.longitude);
    const idx = j * nx + i;
    for (let h = 0; h < times.length; h++) {
      const spd = r.hourly.wind_speed_10m[h];
      const gust = Array.isArray(r.hourly.wind_gusts_10m) ? r.hourly.wind_gusts_10m[h] : null;
      if (typeof spd === "number") {
        const dir = typeof r.hourly.wind_direction_10m[h] === "number" ? r.hourly.wind_direction_10m[h] : 0;
        const d = dir * Math.PI / 180;
        serieU[h][idx] = -spd * Math.sin(d);
        serieV[h][idx] = -spd * Math.cos(d);
      } else if (h > 0) {
        serieU[h][idx] = serieU[h - 1][idx];
        serieV[h][idx] = serieV[h - 1][idx];
      }
      if (typeof gust === "number") serieG[h][idx] = gust;
      else if (h > 0) serieG[h][idx] = serieG[h - 1][idx];
    }
  });

  function moyenneVoisins(serie, h, j, i) {
    let somme = 0, n = 0;
    for (const [dj, di] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const jj = j + dj, ii = i + di;
      if (jj < 0 || jj >= ny || ii < 0 || ii >= nx) continue;
      const valeur = serie[h][jj * nx + ii];
      if (!isNaN(valeur)) { somme += valeur; n++; }
    }
    return n > 0 ? somme / n : NaN;
  }

  // Remplit les cellules NaN par la moyenne des voisins (6 passes), puis 0 pour U/V
  for (let h = 0; h < times.length; h++) {
    for (let pass = 0; pass < 6; pass++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const idx = j * nx + i;
          if (isNaN(serieU[h][idx])) serieU[h][idx] = moyenneVoisins(serieU, h, j, i);
          if (isNaN(serieV[h][idx])) serieV[h][idx] = moyenneVoisins(serieV, h, j, i);
          if (isNaN(serieG[h][idx])) serieG[h][idx] = moyenneVoisins(serieG, h, j, i);
        }
      }
    }
    for (let k = 0; k < nx * ny; k++) {
      if (isNaN(serieU[h][k])) serieU[h][k] = 0;
      if (isNaN(serieV[h][k])) serieV[h][k] = 0;
    }
  }

  if (serieG.some((ligne) => ligne.some((valeur) => typeof valeur !== "number" || !Number.isFinite(valeur)))) {
    return null;
  }

  return { nx, ny, lo1, la1, lo2, la2, dx: pas, dy: pas, times, u: serieU, v: serieV, gusts: serieG };
}

const DELAI_BASE_MS = 2000;
const DELAI_MAX_MS = 30000;

// Backoff exponentiel 2s, 4s, 8s... plafonné, en respectant l'en-tête
// Retry-After envoyé par Open-Meteo sur les 429 (secondes -> ms).
function delaiBackoff(e, retryAfterMs, delaiBase = DELAI_BASE_MS, delaiMax = DELAI_MAX_MS) {
  if (retryAfterMs != null && !isNaN(retryAfterMs)) {
    return Math.min(Math.max(retryAfterMs, delaiBase), delaiMax);
  }
  return Math.min(delaiBase * Math.pow(2, e - 1), delaiMax);
}

function lireDetailErreur(response) {
  // inclure le "reason" renvoyé par Open-Meteo dans le message d'erreur
  return response.text()
    .then((t) => " — " + t.slice(0, 200))
    .catch(() => "");
}

// Retente les erreurs transitoires : 429 (rate limit), 502/503/504 et erreurs
// réseau (fetch failed, ECONNRESET, ETIMEDOUT...) fréquentes sur les runners
// GitHub dont l'IP est déjà sollicitée par meteo.js/routage.js.
async function getJsonAvecRetry(url, essais = 5, delaiBase = DELAI_BASE_MS, delaiMax = DELAI_MAX_MS) {
  for (let e = 1; e <= essais; e++) {
    let response;
    try {
      response = await fetch(url);
    } catch (err) {
      if (e < essais) {
        const delai = delaiBackoff(e, null, delaiBase, delaiMax);
        console.warn(`Erreur réseau (${err && err.message ? err.message : err}) sur la requête, attente ${delai} ms avant essai ${e + 1}/${essais}`);
        await new Promise((r) => setTimeout(r, delai));
        continue;
      }
      throw new Error(`fetch failed après ${essais} essais (${err && err.message ? err.message : err}) : ${url}`);
    }
    if (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) {
      if (e < essais) {
        const ra = response.headers.get("retry-after");
        const delai = delaiBackoff(e, ra != null ? Number(ra) * 1000 : null, delaiBase, delaiMax);
        console.warn(`${response.status} sur la requête, attente ${delai} ms avant essai ${e + 1}/${essais}`);
        await new Promise((r) => setTimeout(r, delai));
        continue;
      }
      const detail = await lireDetailErreur(response);
      throw new Error(`Erreur API (${response.status})${detail} après ${essais} essais : ${url}`);
    }
    if (!response.ok) {
      const detail = await lireDetailErreur(response);
      throw new Error(`Erreur API (${response.status})${detail} : ${url}`);
    }
    return response.json();
  }
}

// Open-Meteo renvoie 429 si trop de points dans UNE requête ET exige que
// latitude et longitude aient le même nombre d'éléments (HTTP 400 sinon) :
// on découpe par ligne de latitude en répétant la latitude pour chaque
// longitude, avec un petit délai entre les appels.
async function getGrilleMultiPoints(lats, lons) {
  const reponses = [];
  for (const lat of lats) {
    const url =
      "https://api.open-meteo.com/v1/forecast?latitude=" + lons.map(() => lat).join(",") +
      "&longitude=" + lons.join(",") +
      "&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn&timezone=UTC" +
      `&forecast_days=${FORECAST_DAYS}&models=${MODELE}`;
    const partie = await getJsonAvecRetry(url);
    if (Array.isArray(partie)) reponses.push(...partie);
    await new Promise((r) => setTimeout(r, 500)); // rester sous la limite de débit (l'IP du runner est déjà sollicitée)
  }
  return reponses;
}

function cacheVentValide(data, brut, maintenantMs = Date.now()) {
  if (!data || data.modeleMeteo !== MODELE || !grilleVentValide(data, maintenantMs)) return false;
  const minLat = data.la1 - (data.ny - 1) * data.dy;
  const maxLat = data.la1;
  const minLon = data.lo1;
  const maxLon = data.lo1 + (data.nx - 1) * data.dx;
  const epsilon = 1e-9;
  return minLat <= brut.minLat - MARGE_DEG + epsilon &&
    maxLat >= brut.maxLat + MARGE_DEG - epsilon &&
    minLon <= brut.minLon - MARGE_DEG + epsilon &&
    maxLon >= brut.maxLon + MARGE_DEG - epsilon;
}

async function main() {
  const brut = bboxRouteBrute();
  if (!brut) {
    console.error("Erreur : aucune bbox (ni routage-*.gpx ni routage-*.json ni position.json).");
    process.exit(1);
  }
  const cache = lireJson(ventFile);
  if (cacheVentValide(cache, brut)) {
    console.log(`Grille vent en cache fraîche (${cache.runId || "run inconnu"}, maj ${cache.updatedAt}) : appel Open-Meteo évité.`);
    return;
  }
  let grille = null, bbox = null;
  for (const pas of [PAS_HAUTE_RES, PAS_REPLI]) {
    bbox = arrondirBbox(brut, pas);
    const { lats, lons } = grilleDepuisBbox(bbox, pas);
    console.log(`Récupération grille vent ${lats.length}x${lons.length} à ${pas}° (modèle ${MODELE}) sur bbox route+${MARGE_DEG}° (lat ${bbox.latMin}..${bbox.latMax}, lon ${bbox.lonMin}..${bbox.lonMax}) : ${lats.length * lons.length} points, ${lats.length} requêtes de ${lons.length} points...`);
    try {
      const reponses = await getGrilleMultiPoints(lats, lons);
      if (!Array.isArray(reponses) || reponses.length === 0) throw new Error("Réponse Open-Meteo inattendue (pas un tableau)");
      grille = construireGrille(reponses, lats, lons, pas);
      if (!grille) throw new Error("Aucune série horaire reçue");
      break;
    } catch (e) {
      if (pas === PAS_HAUTE_RES && /\b429\b/.test(e.message)) {
        console.warn(`429 en ${pas}° après retries : repli sur ${PAS_REPLI}°.`);
        continue;
      }
      throw e;
    }
  }
  if (!grille) throw new Error(`Grille vent indisponible à ${PAS_HAUTE_RES}° et ${PAS_REPLI}°`);

  const payload = {
    updatedAt: new Date().toISOString(),
    runId: process.env.GITHUB_RUN_ID || null,
    source: "Open-Meteo " + MODELE,
    modeleMeteo: MODELE,
    bbox,
    ...grille,
  };
  fs.writeFileSync(ventFile, JSON.stringify(payload));
  const tailleKo = Math.round(fs.statSync(ventFile).size / 1024);
  console.log(`${path.basename(ventFile)} écrit : ${grille.times.length} heures x ${grille.nx * grille.ny} points à ${grille.dx}° (${tailleKo} Ko)`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error("Erreur vent.js :", e.message);
    process.exit(1);
  });
}

module.exports = { construireGrille, bboxRouteBrute, arrondirBbox, grilleDepuisBbox, getGrilleMultiPoints, getJsonAvecRetry, delaiBackoff, cacheVentValide, PAS_HAUTE_RES, PAS_REPLI, MODELE, MARGE_DEG, FORECAST_DAYS };
