// vent.js — calcule la grille de vent (séries horaires U/V) pour les particules
// de la carte de routage (gps-app/routage.html) et l'écrit dans vent.json.
// Lancé par le workflow meteo.yml juste après routage.js : les particules utilisent
// ainsi les MÊMES prévisions Open-Meteo que le routage (même run, même heures).
const fs = require("fs");
const path = require("path");

const REPO = path.join(__dirname, "../../");
const routageFile = path.join(REPO, "routage.json");
const positionFile = path.join(REPO, "position.json");
const ventFile = path.join(REPO, "vent.json");

// Même grille que côté client (routage.html) : 13 x 13 points à 0,5° = zone 6° x 6°
// (assez large pour couvrir la vue fitBounds de la route, assez resserrée pour
// rester sous les limites de volume d'Open-Meteo : 13 x 168 h x 2 = 4392 cellules)
const N = 13;
const PAS = 0.5;
// 4 jours : au-delà, le volume points x heures x variables d'une requête
// dépasse la limite d'Open-Meteo (HTTP 400). Un routage dépasse rarement 4 jours.
const FORECAST_DAYS = 4;

function lireJson(f) {
  try { return JSON.parse(fs.readFileSync(f, "utf-8")); } catch (e) { return null; }
}

function centreDeLaRoute() {
  const r = lireJson(routageFile);
  if (r && r.depuis && r.destination &&
      typeof r.depuis.latitude === "number" && typeof r.destination.latitude === "number") {
    return {
      lat: (r.depuis.latitude + r.destination.latitude) / 2,
      lon: (r.depuis.longitude + r.destination.longitude) / 2,
    };
  }
  const p = lireJson(positionFile);
  if (p && typeof p.latitude === "number") return { lat: p.latitude, lon: p.longitude };
  return null;
}

function indexLePlusProche(arr, v) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < arr.length; i++) {
    const d = Math.abs(arr[i] - v);
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

// Construit la grille U/V à partir de la réponse multi-points Open-Meteo.
// Grille FIXE N x N sur les coordonnées demandées (Open-Meteo arrondit les coordonnées
// renvoyées à sa grille modèle). j = 0 au NORD, i = 0 à l'OUEST (convention du plugin).
function construireGrille(reponses, latC, lonC) {
  const DEMI = (N - 1) / 2;
  const lats = [], lons = [];
  for (let k = -DEMI; k <= DEMI; k++) {
    lats.push(Number((latC + k * PAS).toFixed(3)));
    lons.push(Number((lonC + k * PAS).toFixed(3)));
  }
  const nx = N, ny = N;
  const lo1 = lons[0], lo2 = lons[N - 1];
  const la1 = lats[N - 1], la2 = lats[0];

  const avecHoraires = reponses.find((r) => r && r.hourly && Array.isArray(r.hourly.time) && Array.isArray(r.hourly.wind_speed_10m));
  if (!avecHoraires) return null;
  const times = avecHoraires.hourly.time;

  const serieU = [], serieV = [];
  for (let h = 0; h < times.length; h++) {
    serieU.push(new Array(nx * ny).fill(NaN));
    serieV.push(new Array(nx * ny).fill(NaN));
  }
  reponses.forEach((r) => {
    if (!r || !r.hourly || !Array.isArray(r.hourly.wind_speed_10m)) return;
    const j = N - 1 - indexLePlusProche(lats, r.latitude);
    const i = indexLePlusProche(lons, r.longitude);
    const idx = j * nx + i;
    for (let h = 0; h < times.length; h++) {
      const spd = r.hourly.wind_speed_10m[h];
      if (typeof spd !== "number") {
        if (h > 0) { serieU[h][idx] = serieU[h - 1][idx]; serieV[h][idx] = serieV[h - 1][idx]; }
        continue;
      }
      const dir = typeof r.hourly.wind_direction_10m[h] === "number" ? r.hourly.wind_direction_10m[h] : 0;
      const d = (dir * Math.PI) / 180; // direction d'où vient le vent, depuis le nord, sens horaire
      serieU[h][idx] = -spd * Math.sin(d); // le vent souffle VERS la direction opposée
      serieV[h][idx] = -spd * Math.cos(d);
    }
  });

  // Remplit les cellules NaN par la moyenne des voisins (6 passes), puis 0
  for (let h = 0; h < times.length; h++) {
    for (let pass = 0; pass < 6; pass++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const idx = j * nx + i;
          if (!isNaN(serieU[h][idx])) continue;
          let sU = 0, sV = 0, n = 0;
          [[1, 0], [-1, 0], [0, 1], [0, -1]].forEach(([dj, di]) => {
            const jj = j + dj, ii = i + di;
            if (jj < 0 || jj >= ny || ii < 0 || ii >= nx) return;
            const v = serieU[h][jj * nx + ii];
            if (!isNaN(v)) { sU += v; sV += serieV[h][jj * nx + ii]; n++; }
          });
          if (n > 0) { serieU[h][idx] = sU / n; serieV[h][idx] = sV / n; }
        }
      }
    }
    for (let k = 0; k < nx * ny; k++) {
      if (isNaN(serieU[h][k])) { serieU[h][k] = 0; serieV[h][k] = 0; }
    }
  }

  return { nx, ny, lo1, la1, lo2, la2, dx: PAS, dy: PAS, times, u: serieU, v: serieV };
}

async function getJsonAvecRetry(url, essais = 4) {
  for (let e = 1; e <= essais; e++) {
    const response = await fetch(url);
    if (response.status === 429 && e < essais) {
      const delai = 2000 * Math.pow(2, e - 1); // 2s, 4s, 8s
      console.warn(`429 (rate limit) sur la requête, attente ${delai} ms avant essai ${e + 1}/${essais}`);
      await new Promise((r) => setTimeout(r, delai));
      continue;
    }
    if (!response.ok) {
      // inclure le "reason" renvoyé par Open-Meteo dans le message d'erreur
      let detail = "";
      try { detail = " — " + (await response.text()).slice(0, 200); } catch (e) {}
      throw new Error(`Erreur API (${response.status})${detail} : ${url}`);
    }
    return response.json();
  }
  throw new Error(`Erreur API (429) après ${essais} essais : ${url}`);
}

// Open-Meteo renvoie 429 si trop de points dans UNE requête : on découpe par
// ligne de latitude (N points par appel) avec un petit délai entre les appels.
async function getGrilleMultiPoints(lats, lons) {
  const reponses = [];
  for (const lat of lats) {
    const url =
      "https://api.open-meteo.com/v1/forecast?latitude=" + lat +
      "&longitude=" + lons.join(",") +
      "&hourly=wind_speed_10m,wind_direction_10m&wind_speed_unit=kn&timezone=UTC" +
      `&forecast_days=${FORECAST_DAYS}`;
    const partie = await getJsonAvecRetry(url);
    if (Array.isArray(partie)) reponses.push(...partie);
    await new Promise((r) => setTimeout(r, 200)); // rester sous la limite de débit
  }
  return reponses;
}

async function main() {
  const centre = centreDeLaRoute();
  if (!centre) {
    console.error("Erreur : aucun centre (ni routage.json ni position.json).");
    process.exit(1);
  }
  const DEMI = (N - 1) / 2;
  const lats = [], lons = [];
  for (let k = -DEMI; k <= DEMI; k++) {
    lats.push(Number((centre.lat + k * PAS).toFixed(3)));
    lons.push(Number((centre.lon + k * PAS).toFixed(3)));
  }
  console.log(`Récupération grille vent ${N}x${N} à ${PAS}° centrée sur ${centre.lat.toFixed(3)}, ${centre.lon.toFixed(3)} (${lats.length * lons.length} points, ${lats.length} requêtes de ${lons.length} points)...`);
  const reponses = await getGrilleMultiPoints(lats, lons);
  if (!Array.isArray(reponses) || reponses.length === 0) throw new Error("Réponse Open-Meteo inattendue (pas un tableau)");

  const grille = construireGrille(reponses, centre.lat, centre.lon);
  if (!grille) throw new Error("Aucune série horaire reçue");

  const payload = {
    updatedAt: new Date().toISOString(),
    source: "Open-Meteo",
    centre,
    ...grille,
  };
  fs.writeFileSync(ventFile, JSON.stringify(payload));
  const tailleKo = Math.round(fs.statSync(ventFile).size / 1024);
  console.log(`vent.json écrit : ${grille.times.length} heures x ${N * N} points (${tailleKo} Ko)`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error("Erreur vent.js :", e.message);
    process.exit(1);
  });
}

module.exports = { construireGrille, centreDeLaRoute, getGrilleMultiPoints, getJsonAvecRetry, N, PAS };
