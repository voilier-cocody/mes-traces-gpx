const fs = require("fs");
const path = require("path");
const { parseTimeUtcMs, estDonneeFraiche, timesCouvrentInstant } = require("./fraicheur.js");

const positionFile = path.join(__dirname, "../../position.json");
const destinationFile = path.join(__dirname, "../../destination.json");
const polaireFile = path.join(__dirname, "../../polaire.json");
const MODELE_METEO = process.env.MODELE_METEO || "gfs_seamless"; // modèle Open-Meteo (passé par meteo.yml)
const routageFile = path.join(__dirname, `../../routage-${MODELE_METEO}.json`);
const routageEvitementFile = path.join(__dirname, `../../routage-evitement-${MODELE_METEO}.json`);
// GPX de la trajectoire simulée, dans un sous-dossier : la carte publique ne
// charge que les .gpx à la racine du dépôt, le routage reste donc privé.
const gpxFile = path.join(__dirname, `../../routage/routage-${MODELE_METEO}.gpx`);
const gpxEvitementFile = path.join(__dirname, `../../routage/routage-evitement-${MODELE_METEO}.gpx`);
// Grille de vent du même modèle, écrite par vent.js juste avant : le routage
// s'appuie dessus (mêmes prévisions que les particules de la carte).
const grilleVentFile = path.join(__dirname, `../../vent-${MODELE_METEO}.json`);
// Grille marine 2D du fournisseur actif.
function fichierMerPourSource(source = process.env.METEO_SOURCE || "", modele = process.env.MODELE_METEO || "") {
return path.join(__dirname, source === "open-meteo" && modele ? `../../mer-${modele}.json` : "../../mer.json");
}
const merFile = fichierMerPourSource();
// Masque de terre rasterisé (routage/masque-terre.json) : lecture O(1) en CI.
const masqueFile = path.join(__dirname, "../../routage/masque-terre.json");

const FORECAST_DAYS = 7; // maximum de l'API marine Open-Meteo
const RAYON_TERRE_MN = 3440.065;
const VITESSE_CONSTANTE_DEFAUT_ND = 5;
const SEUIL_MOTEUR_ND = 3;   // sous 3 nd à la voile, on met le moteur
const VITESSE_MOTEUR_ND = 5; // le moteur fait 5 nd
const ECHANTILLONS_ROUTE = 25;
const PAS_SIMULATION_H = 1;
const ECHANTILLON_TRAJECTOIRE_H = 1;
const HORIZON_SIMULATION_H = 20 * 24;
const POSITION_MAX_AGE_MIN = Math.max(1, Number(process.env.POSITION_MAX_AGE_MIN) || 360);
const MARGE_TERRE_DEFAUT_MN = 1;

// Paramètres du routeur isochrone (compromis précision / temps runner GitHub)
const ISOCHRONE_ACTIF = true;
const ISOCHRONE_MAX_H = FORECAST_DAYS * 24;
const ISOCHRONE_RES_DEG = 0.1;
const ISOCHRONE_CAP_PAS_DEG = 15;
const ISOCHRONE_DT_H = 1;
const ISOCHRONE_MAX_ITERATIONS = Math.max(1, Math.floor(Number(process.env.ISOCHRONE_MAX_ITERATIONS) || 2000000));
const PENALITE_VIREMENT_H = 0.08; // ~5 min équivalentes par changement d'amure
const PENALITE_ROTATION_PAR_DEG_H = 1 / 180;
const ROTATION_RECUL_MAX_DEG = 90;

// --- LECTURE DES FICHIERS DE CONFIGURATION ---

function lireJson(fichier) {
  if (!fs.existsSync(fichier)) return null;
  try {
    return JSON.parse(fs.readFileSync(fichier, "utf-8"));
  } catch (e) {
    console.warn(path.basename(fichier) + " illisible :", e.message);
    return null;
  }
}

function lireDestination() {
  const d = lireJson(destinationFile);
  if (!d || d.active !== true) return null;
  if (typeof d.latitude !== "number" || typeof d.longitude !== "number") return null;
  return d;
}

function lirePolaire() {
  const p = lireJson(polaireFile);
  if (!p || !Array.isArray(p.vents_nd) || !Array.isArray(p.twa_deg) || !Array.isArray(p.vitesses_nd)) return null;
  if (p.vents_nd.length < 2 || p.twa_deg.length < 2) return null;
  if (p.vitesses_nd.length !== p.vents_nd.length) return null;
  if (!p.vitesses_nd.every(function(r) { return Array.isArray(r) && r.length === p.twa_deg.length; })) return null;
  return p;
}

function extraireAgePositionMin(position, maintenantMs) {
  const brut = position && (position.timestamp || position.updatedAt || position.time || position.date);
  if (!brut) return null;
  const ts = typeof brut === "number"
    ? (brut < 1e12 ? brut * 1000 : brut)
    : Date.parse(String(brut));
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, Math.round((maintenantMs - ts) / 60000));
}

function positionEstPerimee(ageMin) {
  return ageMin === null || !Number.isFinite(ageMin) || ageMin > POSITION_MAX_AGE_MIN;
}

// --- GÉOMÉTRIE ---

function toRad(d) { return d * Math.PI / 180; }
function toDeg(r) { return r * 180 / Math.PI; }
function norm360(a) { return ((a % 360) + 360) % 360; }

function distanceMn(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * RAYON_TERRE_MN * Math.asin(Math.min(1, Math.sqrt(a)));
}

function capDeg(lat1, lon1, lat2, lon2) {
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
  return norm360(toDeg(Math.atan2(y, x)));
}

function estRotationReculInterdite(noeud, pNext, arrivee, rotation, evitementMeteo) {
  if (!evitementMeteo || rotation <= ROTATION_RECUL_MAX_DEG) return false;
  const distanceAvant = distanceMn(noeud.lat, noeud.lon, arrivee.latitude, arrivee.longitude);
  const distanceApres = distanceMn(pNext.latitude, pNext.longitude, arrivee.latitude, arrivee.longitude);
  return distanceApres > distanceAvant;
}

// Écart signé a - b ramené dans ]-180, 180]
function ecartCap(a, b) {
  let d = (a - b) % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

function avancer(lat, lon, cap, distMn) {
  const d = distMn / RAYON_TERRE_MN;
  const lat2 = Math.asin(
    Math.sin(toRad(lat)) * Math.cos(d) +
    Math.cos(toRad(lat)) * Math.sin(d) * Math.cos(toRad(cap))
  );
  const lon2 = toRad(lon) + Math.atan2(
    Math.sin(toRad(cap)) * Math.sin(d) * Math.cos(toRad(lat)),
    Math.cos(d) - Math.sin(toRad(lat)) * Math.sin(lat2)
  );
  return { latitude: toDeg(lat2), longitude: toDeg(lon2) };
}

function pointRoute(depart, arrivee, f) {
  const lat1 = toRad(depart.latitude), lon1 = toRad(depart.longitude);
  const lat2 = toRad(arrivee.latitude), lon2 = toRad(arrivee.longitude);
  const d = 2 * Math.asin(Math.min(1, Math.sqrt(
    Math.sin((lat2 - lat1) / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2
  )));
  if (d === 0) return { latitude: depart.latitude, longitude: depart.longitude };
  const A = Math.sin((1 - f) * d) / Math.sin(d);
  const B = Math.sin(f * d) / Math.sin(d);
  const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
  const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
  const z = A * Math.sin(lat1) + B * Math.sin(lat2);
  return { latitude: toDeg(Math.atan2(z, Math.sqrt(x * x + y * y))), longitude: toDeg(Math.atan2(y, x)) };
}

// --- POLAIRE, ÉTAT DE LA MER ET RÈGLE UNIFIÉE VOILE / MOTEUR / PRÈS ---

function lerp(a, b, f) { return a + (b - a) * f; }

function lerpAngle(a, b, f) {
  return norm360(a + ecartCap(b, a) * f);
}

function indiceBorne(v, table) {
  if (v <= table[0]) return 0;
  if (v >= table[table.length - 1]) return table.length - 2;
  for (let i = 0; i < table.length - 1; i++) {
    if (v >= table[i] && v <= table[i + 1]) return i;
  }
  return table.length - 2;
}

function polarVitesse(polaire, tws, twa) {
  const vi = indiceBorne(tws, polaire.vents_nd);
  const ti = indiceBorne(twa, polaire.twa_deg);
  const fv = (tws - polaire.vents_nd[vi]) / ((polaire.vents_nd[vi + 1] - polaire.vents_nd[vi]) || 1);
  const ft = (twa - polaire.twa_deg[ti]) / ((polaire.twa_deg[ti + 1] - polaire.twa_deg[ti]) || 1);
  const v00 = polaire.vitesses_nd[vi][ti];
  const v01 = polaire.vitesses_nd[vi][ti + 1];
  const v10 = polaire.vitesses_nd[vi + 1][ti];
  const v11 = polaire.vitesses_nd[vi + 1][ti + 1];
  return lerp(lerp(v00, v01, ft), lerp(v10, v11, ft), fv);
}

function penaliteMer(polaire, hauteurMer, twa) {
  const conf = polaire.penaliteMer || {};
  const coef = twa < 90
    ? (typeof conf.auPres_par_m === "number" ? conf.auPres_par_m : 0.12)
    : (typeof conf.autre_par_m === "number" ? conf.autre_par_m : 0.04);
  const seuil = typeof conf.seuil_m === "number" ? conf.seuil_m : 0.5;
  const min = typeof conf.min === "number" ? conf.min : 0.5;
  if (hauteurMer <= seuil) return 1;
  return Math.max(min, 1 - coef * (hauteurMer - seuil));
}

function coefAjustementPolaire(polaire) {
  const pct = polaire && typeof polaire.ajustementVitesse_pct === "number" ? polaire.ajustementVitesse_pct : 100;
  return (pct > 0 ? pct : 100) / 100;
}

// Règle unique partagée par Dijkstra, isochrones et simulateur :
// - si la vitesse voile au meilleur angle tenable (max(twa, twaMin)) < SEUIL_MOTEUR_ND,
//   on passe au moteur (cap direct, vitesse VITESSE_MOTEUR_ND) ;
// - sinon, si cap souhaité est dans l'angle mort (twa < twaMin), on abat à ±twaMin
//   et on expose aussi la VMG projetée sur capSouhaite pour les graphes statiques.
function evaluerAllure(m, capSouhaite, twaMin, vitesseVoileFn, vitesseFn) {
  const ecartVent = ecartCap(capSouhaite, m.wdir);
  const twaBrut = Math.abs(ecartVent);
  const auMoteur = vitesseVoileFn(m, Math.max(twaBrut, twaMin)) < SEUIL_MOTEUR_ND;
  if (auMoteur) {
    return {
      cap: norm360(capSouhaite),
      twa: twaBrut,
      amure: 0,
      auMoteur: true,
      vitesse: VITESSE_MOTEUR_ND,
      vmgCap: VITESSE_MOTEUR_ND
    };
  }
  if (twaBrut < twaMin) {
    const amure = ecartVent >= 0 ? 1 : -1;
    const capBord = norm360(m.wdir + amure * twaMin);
    const vBord = vitesseFn(m, twaMin);
    const vmgCap = Math.max(0.5, vBord * Math.cos(toRad(twaMin - twaBrut)));
    return {
      cap: capBord,
      twa: twaMin,
      amure: amure,
      auMoteur: false,
      vitesse: vBord,
      vmgCap: vmgCap
    };
  }
  const v = vitesseFn(m, twaBrut);
  return {
    cap: norm360(capSouhaite),
    twa: twaBrut,
    amure: ecartVent >= 0 ? 1 : -1,
    auMoteur: false,
    vitesse: v,
    vmgCap: v
  };
}

// --- MASQUE DE TERRE RASTERISÉ ---

function construireMasqueTerre() {
  const data = lireJson(masqueFile);
  if (!data || !Array.isArray(data.runs) ||
      typeof data.minLat !== "number" || typeof data.resDeg !== "number" ||
      typeof data.nLat !== "number" || typeof data.nLon !== "number") return null;

  const grid = new Uint8Array(data.nLat * data.nLon);
  let pos = 0, val = 0;
  for (const count of data.runs) {
    if (val === 1) grid.fill(1, pos, pos + count);
    pos += count;
    val = 1 - val;
  }

  function cellule(lat, lon) {
    if (lat < data.minLat || lat > data.maxLat || lon < data.minLon || lon > data.maxLon) return 0;
    const i = Math.min(data.nLat - 1, Math.max(0, Math.floor((lat - data.minLat) / data.resDeg)));
    const j = Math.min(data.nLon - 1, Math.max(0, Math.floor((lon - data.minLon) / data.resDeg)));
    return grid[i * data.nLon + j];
  }

  return {
    resDeg: data.resDeg,
    estSurTerre: function(lat, lon, margeMn) {
      if (cellule(lat, lon)) return true;
      if (margeMn > 0) {
        for (let k = 0; k < 8; k++) {
          const p = avancer(lat, lon, k * 45, margeMn);
			if (cellule(p.latitude, p.longitude)) return true;
}
}
return false;
}
};
}
function combinerMasqueMer(masque, grilleMer) {
  if (!grilleMer || !grilleMer.aMasqueNoaa || typeof grilleMer.estTerreNoaa !== "function") return masque;
  return {
    resDeg: masque ? masque.resDeg : grilleMer.resDeg,
    estSurTerre: function(lat, lon, margeMn) {
      if (grilleMer.estTerreNoaa(lat, lon)) return true;
      if (masque && masque.estSurTerre(lat, lon, margeMn)) return true;
      if (margeMn > 0) {
        for (let k = 0; k < 8; k++) {
          const p = avancer(lat, lon, k * 45, margeMn);
          if (grilleMer.estTerreNoaa(p.latitude, p.longitude)) return true;
        }
      }
      return false;
    },
  };
}
function segmentLibre(lat1, lon1, lat2, lon2, masque, margeMn) {
if (!masque) return true;
const dist = distanceMn(lat1, lon1, lat2, lon2);
if (dist <= 0) return !masque.estSurTerre(lat1, lon1, margeMn);
const cap = capDeg(lat1, lon1, lat2, lon2);
const pas = Math.min(0.5, dist);
for (let d = pas; d <= dist; d += pas) {
const p = avancer(lat1, lon1, cap, d);
if (masque.estSurTerre(p.latitude, p.longitude, margeMn)) return false;
}
return !masque.estSurTerre(lat2, lon2, margeMn);
}
// --- PRÉVISIONS OPEN-METEO & GRILLE 2D SPATIO-TEMPORELLE ---
async function getJson(url, tentative) {
tentative = tentative || 1;
const response = await fetch(url);
if ((response.status === 429 || response.status >= 500) && tentative < 6) {
const attente = tentative * 10000;
console.warn(`API ${response.status}, nouvelle tentative dans ${attente / 1000} s...`);
await new Promise(function(r) { setTimeout(r, attente); });
return getJson(url, tentative + 1);
}
if (!response.ok) {
throw new Error(`Erreur API (${response.status}) : ${url.slice(0, 120)}...`);
}
return response.json();
}
function horizonPrevision(prev) {
if (!prev || !Array.isArray(prev.times) || prev.times.length < 2) throw new Error("Horizon de prévision invalide");
const debutMs = parseTimeUtcMs(prev.times[0]);
const finMs = parseTimeUtcMs(prev.times[prev.times.length - 1]);
if (!Number.isFinite(debutMs) || !Number.isFinite(finMs) || finMs <= debutMs) throw new Error("Horizon de prévision invalide");
return { debutMs, finMs };
}
function estDansHorizon(prev, tMs) {
const horizon = horizonPrevision(prev);
return Number.isFinite(tMs) && tMs >= horizon.debutMs && tMs <= horizon.finMs;
}
function serieGrilleValide(serie, nbTimes, nbCellules) {
return Array.isArray(serie) && serie.length === nbTimes && serie.every((ligne) =>
Array.isArray(ligne) && ligne.length === nbCellules && ligne.every((v) => typeof v === "number" && Number.isFinite(v))
);
}
function grilleVentValide(g, maintenantMs = Date.now(), runId = "") {
if (!g || !Array.isArray(g.times) || g.times.length < 2 ||
!Number.isInteger(g.nx) || !Number.isInteger(g.ny) || g.nx < 2 || g.ny < 2 ||
!Number.isFinite(g.lo1) || !Number.isFinite(g.la1) || !Number.isFinite(g.dx) || !Number.isFinite(g.dy) || g.dx <= 0 || g.dy <= 0) return false;
const nbCellules = g.nx * g.ny;
if (!serieGrilleValide(g.u, g.times.length, nbCellules) ||
!serieGrilleValide(g.v, g.times.length, nbCellules) ||
!serieGrilleValide(g.gusts, g.times.length, nbCellules)) return false;
const timesMs = g.times.map(parseTimeUtcMs);
return timesCouvrentInstant(timesMs, maintenantMs) && estDonneeFraiche(g, maintenantMs, runId);
}
function lireGrilleVent(maintenantMs = Date.now(), data = lireJson(grilleVentFile), runId = "") {
const g = data;
if (!grilleVentValide(g, maintenantMs, runId)) return null;
const timesMs = g.times.map(parseTimeUtcMs);
const stepMs = timesMs.length > 1 ? Math.max(60000, timesMs[1] - timesMs[0]) : 3600000;
const maxLon = g.lo1 + (g.nx - 1) * g.dx;
const minLat = g.la1 - (g.ny - 1) * g.dy;
function champEn(champ, lat, lon, hIdx) {
const x = (lon - g.lo1) / g.dx;
const y = (g.la1 - lat) / g.dy;
const i = Math.min(g.nx - 2, Math.max(0, Math.floor(x)));
const j = Math.min(g.ny - 2, Math.max(0, Math.floor(y)));
const fx = Math.min(1, Math.max(0, x - i));
const fy = Math.min(1, Math.max(0, y - j));
const idx = function(jj, ii) { return jj * g.nx + ii; };
return lerp(
lerp(champ[hIdx][idx(j, i)], champ[hIdx][idx(j, i + 1)], fx),
lerp(champ[hIdx][idx(j + 1, i)], champ[hIdx][idx(j + 1, i + 1)], fx),
fy
);
}
function uvEn(lat, lon, hIdx) {
return { u: champEn(g.u, lat, lon, hIdx), v: champEn(g.v, lat, lon, hIdx) };
}
function ventAuTemps(lat, lon, tMs) {
if (tMs < timesMs[0] || tMs > timesMs[timesMs.length - 1]) throw new Error("Hors horizon de prévision de la grille");
const posT = (tMs - timesMs[0]) / stepMs;
const h0 = Math.min(g.times.length - 1, Math.max(0, Math.floor(posT)));
const h1 = Math.min(g.times.length - 1, h0 + 1);
const ft = h0 === h1 ? 0 : Math.min(1, Math.max(0, posT - h0));
const a = uvEn(lat, lon, h0);
const b = ft > 0 ? uvEn(lat, lon, h1) : a;
const u = lerp(a.u, b.u, ft);
const v = lerp(a.v, b.v, ft);
const tws = Math.sqrt(u * u + v * v);
const wdir = norm360(Math.atan2(-u, -v) * 180 / Math.PI);
const gusts = lerp(champEn(g.gusts, lat, lon, h0), champEn(g.gusts, lat, lon, h1), ft);
return { tws: tws, wdir: wdir, gusts: gusts };
}
return {
runId: g.runId || null,
updatedAt: g.updatedAt,
source: g.source || null,
cycleId: g.cycle_id || null,
times: g.times,
timesMs: timesMs,
couvre: function(lat, lon) {
return lat >= minLat && lat <= g.la1 && lon >= g.lo1 && lon <= maxLon;
},
ventAuPoint: function(lat, lon, h) {
const hIdx = Math.min(g.times.length - 1, Math.max(0, h));
return ventAuTemps(lat, lon, timesMs[hIdx]);
},
ventAuTemps: ventAuTemps
};
}
function estSourceNoaa(...sources) {
return sources.some(function(source) {
return source === "noaa" || typeof source === "string" && source.startsWith("NOAA NOMADS");
});
}
function normaliser(reponse, variables) {
if (reponse && reponse.error) {
throw new Error("API Open-Meteo : " + (reponse.reason || "erreur inconnue"));
}
const parPoint = Array.isArray(reponse) ? reponse : [reponse];
if (!parPoint[0] || !parPoint[0].hourly || !Array.isArray(parPoint[0].hourly.time)) {
throw new Error("Réponse API Open-Meteo sans prévisions horaires (hourly)");
}
const out = { time: parPoint[0].hourly.time };
for (const v of variables) {
out[v] = parPoint.map(function(p) { return p.hourly ? p.hourly[v] : null; });
}
return out;
}
const VARIABLES_MER = [
  "wind_wave_height",
  "wind_wave_direction",
  "swell_wave_height",
  "swell_wave_direction",
];
const VARIABLES_MER_TOTALE = ["wave_height", "wave_direction"];
function grilleMerValide(m, maintenantMs = Date.now(), runId = "") {
  if (!m || !Array.isArray(m.times) || m.times.length < 2 ||
    !Number.isInteger(m.nx) || !Number.isInteger(m.ny) || m.nx < 2 || m.ny < 2 ||
    !Number.isFinite(m.lo1) || !Number.isFinite(m.la1) ||
    !Number.isFinite(m.dx) || !Number.isFinite(m.dy) || m.dx <= 0 || m.dy <= 0 ||
    (m.mode_mer != null && m.mode_mer !== "total" && m.mode_mer !== "partitions")) return false;
  const nbCellules = m.nx * m.ny;
  const variables = m.mode_mer === "total" ? VARIABLES_MER_TOTALE : VARIABLES_MER;
  for (const v of variables) {
    if (!serieGrilleValide(m[v], m.times.length, nbCellules)) return false;
  }
  const noaa = typeof m.source === "string" && m.source.startsWith("NOAA NOMADS");
  if (noaa && !Array.isArray(m.noaa_land_cells)) return false;
  if (Array.isArray(m.noaa_land_cells) && (m.noaa_land_cells_count !== m.noaa_land_cells.length ||
    m.noaa_land_cells.some((idx) => !Number.isInteger(idx) || idx < 0 || idx >= nbCellules))) return false;
  const timesMs = m.times.map(parseTimeUtcMs);
  return timesCouvrentInstant(timesMs, maintenantMs) && estDonneeFraiche(m, maintenantMs, runId);
}
function lireGrilleMer(maintenantMs = Date.now(), data = lireJson(merFile), runId = "") {
  const g = data;
  if (!grilleMerValide(g, maintenantMs, runId)) return null;
  const timesMs = g.times.map(parseTimeUtcMs);
  const stepMs = timesMs.length > 1 ? Math.max(60000, timesMs[1] - timesMs[0]) : 3600000;
  const maxLon = g.lo1 + (g.nx - 1) * g.dx;
  const minLat = g.la1 - (g.ny - 1) * g.dy;

  function couvre(lat, lon) {
    return Number.isFinite(lat) && Number.isFinite(lon) &&
      lat >= minLat - 1e-9 && lat <= g.la1 + 1e-9 &&
      lon >= g.lo1 - 1e-9 && lon <= maxLon + 1e-9;
  }

  function champEn(serie, lat, lon, hIdx, angulaire = false, optionnelle = false) {
    if (!couvre(lat, lon)) throw new Error("Position hors de la grille marine");
    const x = (lon - g.lo1) / g.dx;
    const y = (g.la1 - lat) / g.dy;
    const i = Math.min(g.nx - 2, Math.max(0, Math.floor(x)));
    const j = Math.min(g.ny - 2, Math.max(0, Math.floor(y)));
    const fx = Math.min(1, Math.max(0, x - i));
    const fy = Math.min(1, Math.max(0, y - j));
    const idx = (jj, ii) => jj * g.nx + ii;
    const v00 = serie[hIdx][idx(j, i)];
    const v01 = serie[hIdx][idx(j, i + 1)];
    const v10 = serie[hIdx][idx(j + 1, i)];
    const v11 = serie[hIdx][idx(j + 1, i + 1)];
    if (optionnelle) {
      const valeurs = [v00, v01, v10, v11];
      const poids = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
      let resultat = 0;
      for (let k = 0; k < valeurs.length; k++) {
        if (poids[k] === 0) continue;
        if (!Number.isFinite(valeurs[k])) return null;
        resultat += valeurs[k] * poids[k];
      }
      return resultat;
    }
    if (angulaire) {
      return lerpAngle(lerpAngle(v00, v01, fx), lerpAngle(v10, v11, fx), fy);
    }
    return lerp(lerp(v00, v01, fx), lerp(v10, v11, fx), fy);
  }

  function serieAuTemps(serie, lat, lon, tMs, angulaire = false, optionnelle = false) {
    if (tMs < timesMs[0] || tMs > timesMs[timesMs.length - 1]) {
      throw new Error("Hors horizon de prévision marine");
    }
    const posT = (tMs - timesMs[0]) / stepMs;
    const h0 = Math.min(g.times.length - 1, Math.max(0, Math.floor(posT)));
    const h1 = Math.min(g.times.length - 1, h0 + 1);
    const ft = h0 === h1 ? 0 : Math.min(1, Math.max(0, posT - h0));
    const a = champEn(serie, lat, lon, h0, angulaire, optionnelle);
    const b = ft > 0 ? champEn(serie, lat, lon, h1, angulaire, optionnelle) : a;
    if (optionnelle && (!Number.isFinite(a) || !Number.isFinite(b))) return null;
    const valeur = angulaire ? lerpAngle(a, b, ft) : lerp(a, b, ft);
    return optionnelle && !Number.isFinite(valeur) ? null : valeur;
  }

  function serieOptionnelleAuTemps(serie, lat, lon, tMs) {
    if (!Array.isArray(serie) || serie.length !== g.times.length || serie.some((ligne) =>
      !Array.isArray(ligne) || ligne.length !== g.nx * g.ny
    )) return null;
    return serieAuTemps(serie, lat, lon, tMs, false, true);
  }

  const noaaLandCells = Array.isArray(g.noaa_land_cells) ? new Set(g.noaa_land_cells) : null;
  function estTerreNoaa(lat, lon) {
    if (!noaaLandCells || !couvre(lat, lon)) return false;
    const i = Math.round((lon - g.lo1) / g.dx);
    const j = Math.round((g.la1 - lat) / g.dy);
    return noaaLandCells.has(j * g.nx + i);
  }

  return {
    runId: g.runId || null,
    updatedAt: g.updatedAt,
    source: g.source || null,
    cycleId: g.cycle_id || null,
    modeMer: g.mode_mer === "total" ? "total" : "partitions",
    times: g.times,
    timesMs,
    resDeg: Math.max(g.dx, g.dy),
    couvre,
    aMasqueNoaa: Boolean(noaaLandCells && noaaLandCells.size > 0),
    estTerreNoaa,
    merAuTemps: function(lat, lon, tMs) {
      if (g.mode_mer === "total") {
        return {
          wave: serieAuTemps(g.wave_height, lat, lon, tMs),
          waveDir: serieAuTemps(g.wave_direction, lat, lon, tMs, true),
          wavePeriod: serieOptionnelleAuTemps(g.wave_period, lat, lon, tMs),
          swell: null,
          swellDir: null,
          swellPeriod: null,
          modeMer: "total",
        };
      }
      return {
        wave: serieAuTemps(g.wind_wave_height, lat, lon, tMs),
        waveDir: serieAuTemps(g.wind_wave_direction, lat, lon, tMs, true),
        wavePeriod: serieOptionnelleAuTemps(g.wind_wave_period, lat, lon, tMs),
        swell: serieAuTemps(g.swell_wave_height, lat, lon, tMs),
        swellDir: serieAuTemps(g.swell_wave_direction, lat, lon, tMs, true),
        swellPeriod: serieOptionnelleAuTemps(g.swell_wave_period, lat, lon, tMs),
        modeMer: "partitions",
      };
    },
  };
}
async function previsionsRoute(points, grille, maintenantMs = Date.now()) {
const grilleMer = lireGrilleMer(maintenantMs);
const noaa = estSourceNoaa(
process.env.METEO_SOURCE,
grille && grille.source,
grilleMer && grilleMer.source,
(lireJson(grilleVentFile) || {}).source,
(lireJson(merFile) || {}).source
);
if (!grilleMer) {
if (noaa) throw new Error("Grille marine NOAA absente, périmée ou incomplète : aucun repli Open-Meteo");
throw new Error("mer.json absent, périmé ou incomplet : grille marine 2D requise");
}
const lats = points.map(function(p) { return p.latitude.toFixed(4); }).join(",");
const lons = points.map(function(p) { return p.longitude.toFixed(4); }).join(",");
if (grille && points.some((p) => !grille.couvre(p.latitude, p.longitude))) {
if (noaa) throw new Error("La grille vent NOAA ne couvre pas toute la route : aucun repli Open-Meteo");
console.warn(`vent-${MODELE_METEO}.json ne couvre pas toute la route : repli sur l'API forecast.`);
grille = null;
}
let f;
if (grille) {
const ws = [], wd = [], wg = [];
for (let i = 0; i < points.length; i++) {
const a = [], b = [], c = [];
for (let h = 0; h < grille.times.length; h++) {
const v = grille.ventAuPoint(points[i].latitude, points[i].longitude, h);
a.push(v.tws); b.push(v.wdir); c.push(v.gusts);
}
ws.push(a); wd.push(b); wg.push(c);
}
f = { time: grille.times, wind_speed_10m: ws, wind_direction_10m: wd, wind_gusts_10m: wg };
} else {
if (noaa) throw new Error("Grille vent NOAA absente, périmée ou incomplète : aucun repli Open-Meteo");
console.warn(`vent-${MODELE_METEO}.json absent, périmé ou incomplet : repli sur l'API forecast (modèle ${MODELE_METEO}).`);
const commonVent = `latitude=${lats}&longitude=${lons}&timezone=UTC&forecast_days=${FORECAST_DAYS}&models=${MODELE_METEO}`;
const forecast = await getJson(
`https://api.open-meteo.com/v1/forecast?${commonVent}` +
    `&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn`
);
f = normaliser(forecast, ["wind_speed_10m", "wind_direction_10m", "wind_gusts_10m"]);
const rafalesValides = Array.isArray(f.wind_gusts_10m) && f.wind_gusts_10m.length === points.length &&
f.wind_gusts_10m.every((serie) => Array.isArray(serie) && serie.length === f.time.length &&
serie.every((v) => typeof v === "number" && Number.isFinite(v)));
if (!rafalesValides) throw new Error("Rafales Open-Meteo indisponibles ou incomplètes");
}
return {
times: f.time,
grille: grille || null,
grilleMer,
forecast: {
wind_speed_10m: f.wind_speed_10m,
wind_direction_10m: f.wind_direction_10m,
wind_gusts_10m: f.wind_gusts_10m
}
};
}
// --- INTERPOLATION SPATIO-TEMPORELLE (GRILLE 2D EN PRIORITÉ) ---
function valeurPoint(table, i, f, j, g) {
const a = lerp(table[i][j], table[i + 1][j], f);
const b = lerp(table[i][j + 1], table[i + 1][j + 1], f);
return lerp(a, b, g);
}
function anglePoint(table, i, f, j, g) {
const a = lerpAngle(table[i][j], table[i + 1][j], f);
const b = lerpAngle(table[i][j + 1], table[i + 1][j + 1], f);
return lerpAngle(a, b, g);
}
function previsionsAuPoint(prev, nbPoints, pasMn, s, tMs, lat, lon) {
const t0 = parseTimeUtcMs(prev.times[0]);
const tFin = parseTimeUtcMs(prev.times[prev.times.length - 1]);
if (!Number.isFinite(tMs) || tMs < t0 || tMs > tFin) throw new Error("Hors horizon de prévision");
const H = prev.times.length;
const x = Math.min(Math.max(s / (pasMn || 1), 0), nbPoints - 1.001);
const i = Math.floor(x);
const f = x - i;
let j = Math.floor((tMs - t0) / 3600000);
let g = (tMs - t0) / 3600000 - j;
if (j >= H - 1) { j = H - 2; g = 1; }
else if (j < 0) { j = 0; g = 0; }
let tws, wdir, gusts;
if (prev.grille && typeof lat === "number" && typeof lon === "number" && prev.grille.couvre(lat, lon)) {
const v = prev.grille.ventAuTemps(lat, lon, tMs);
tws = v.tws;
wdir = v.wdir;
gusts = v.gusts;
} else {
tws = valeurPoint(prev.forecast.wind_speed_10m, i, f, j, g);
wdir = anglePoint(prev.forecast.wind_direction_10m, i, f, j, g);
gusts = valeurPoint(prev.forecast.wind_gusts_10m, i, f, j, g);
}
if (!prev.grilleMer || !prev.grilleMer.couvre(lat, lon)) {
  throw new Error("Position hors de la grille marine");
}
const mer = prev.grilleMer.merAuTemps(lat, lon, tMs);
return {
  tws,
  wdir,
  gusts,
  wave: mer.wave,
  waveDir: mer.waveDir,
  wavePeriod: mer.wavePeriod,
  swell: mer.swell,
  swellDir: mer.swellDir,
  swellPeriod: mer.swellPeriod,
  modeMer: mer.modeMer,
};
}
// --- ROUTEUR ISOCHRONE DÉPENDANT DU TEMPS ---
function creerTasAstar() {
  const tas = [];
  function superieur(a, b) {
    return a.f < b.f || (a.f === b.f && a.cost < b.cost);
  }
  function push(element) {
    tas.push(element);
    let i = tas.length - 1;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (!superieur(tas[i], tas[parent])) break;
      [tas[i], tas[parent]] = [tas[parent], tas[i]];
      i = parent;
    }
  }
  function pop() {
    const premier = tas[0];
    const dernier = tas.pop();
    if (tas.length > 0) {
      tas[0] = dernier;
      let i = 0;
      while (true) {
        const gauche = i * 2 + 1, droite = gauche + 1;
        let plusPetit = i;
        if (gauche < tas.length && superieur(tas[gauche], tas[plusPetit])) plusPetit = gauche;
        if (droite < tas.length && superieur(tas[droite], tas[plusPetit])) plusPetit = droite;
        if (plusPetit === i) break;
        [tas[i], tas[plusPetit]] = [tas[plusPetit], tas[i]];
        i = plusPetit;
      }
    }
    return premier;
  }
  return { push: push, pop: pop, taille: function() { return tas.length; } };
}

function routageIsochrone(depart, arrivee, tDepartMs, prev, nbPoints, pasMn, distanceTotale, vitesseFn, vitesseVoileFn, twaMin, rayonArriveeMn, masque, margeTerreMn, vitesseMaxNd, evitementMeteo = false, options = {}) {
  if (!ISOCHRONE_ACTIF) return null;
  const maxIterations = Number.isInteger(options.maxIterations) && options.maxIterations > 0
    ? options.maxIterations : ISOCHRONE_MAX_ITERATIONS;
  const diagnostics = options.diagnostics || null;
  if (diagnostics) {
    diagnostics.limiteIterationsAtteinte = false;
    diagnostics.maxIterations = maxIterations;
  }
  const horizon = horizonPrevision(prev);
  const dtMs = ISOCHRONE_DT_H * 3600000;
  const maxPas = Math.max(0, Math.min(ISOCHRONE_MAX_H, HORIZON_SIMULATION_H, Math.floor((horizon.finMs - tDepartMs) / dtMs)));
  const vitesseMax = Math.max(0.5, vitesseMaxNd || VITESSE_MOTEUR_ND);
  const marge = 2;
  const latMin = Math.min(depart.latitude, arrivee.latitude) - marge;
  const latMax = Math.max(depart.latitude, arrivee.latitude) + marge;
  const lonMin = Math.min(depart.longitude, arrivee.longitude) - marge;
  const lonMax = Math.max(depart.longitude, arrivee.longitude) + marge;
  const nLat = Math.ceil((latMax - latMin) / ISOCHRONE_RES_DEG) + 1;
  const nLon = Math.ceil((lonMax - lonMin) / ISOCHRONE_RES_DEG) + 1;
  const modeDepartTerre = masque && masque.estSurTerre(depart.latitude, depart.longitude, 0);
  const modeDestinationTerre = masque && masque.estSurTerre(arrivee.latitude, arrivee.longitude, 0);
  const modeDestinationCotiere = masque && !modeDestinationTerre &&
    masque.estSurTerre(arrivee.latitude, arrivee.longitude, margeTerreMn);
  const margeApproche = !masque ? null : (modeDestinationTerre || modeDestinationCotiere ? 0 : margeTerreMn);
  if (modeDestinationCotiere) {
    console.warn("Destination en mer dans la marge côtière : approche finale à 0 mn dans le rayon d’arrivée.");
  }

  function celluleDe(lat, lon) {
    const i = Math.floor((lat - latMin) / ISOCHRONE_RES_DEG);
    const j = Math.floor((lon - lonMin) / ISOCHRONE_RES_DEG);
    if (i < 0 || i >= nLat || j < 0 || j >= nLon) return -1;
    return i * nLon + j;
  }
  function cle(step, cellule, amure, cap) {
    const secteurCap = Math.round(norm360(cap) / ISOCHRONE_CAP_PAS_DEG) % (360 / ISOCHRONE_CAP_PAS_DEG);
    return step + ":" + cellule + ":" + amure + ":" + secteurCap;
  }
  function heuristique(noeud) {
    return distanceMn(noeud.lat, noeud.lon, arrivee.latitude, arrivee.longitude) / vitesseMax;
  }
  function arriveeAtteinte(noeud) {
    if (distanceMn(noeud.lat, noeud.lon, arrivee.latitude, arrivee.longitude) > rayonArriveeMn) return false;
    const segmentFinalLibre = (noeud.step === 0 && modeDepartTerre) || modeDestinationTerre ||
      !masque || segmentLibre(noeud.lat, noeud.lon, arrivee.latitude, arrivee.longitude, masque, margeApproche);
    if (!segmentFinalLibre) return false;
    if (evitementMeteo) {
      const mArrivee = previsionsAuPoint(prev, nbPoints, pasMn, distanceTotale, noeud.t, arrivee.latitude, arrivee.longitude);
      if (depassementsRouges(mArrivee).length > 0) return false;
    }
    return true;
  }
  function météo(noeud) {
    const sEst = Math.max(0, distanceTotale - distanceMn(noeud.lat, noeud.lon, arrivee.latitude, arrivee.longitude));
    return previsionsAuPoint(prev, nbPoints, pasMn, sEst, noeud.t, noeud.lat, noeud.lon);
  }
  function reconstruire(dernier) {
    const chaine = [];
    for (let cur = dernier; cur; cur = cur.parent) chaine.push(cur);
    chaine.reverse();
    const track = [];
    for (let k = 0; k < chaine.length - 1; k++) {
      const a = chaine[k], b = chaine[k + 1];
      const mPoint = evitementMeteo && a.meteoEvitement ? a.meteoEvitement : b;
      track.push({
        t: a.t, s: a.s, lat: a.lat, lon: a.lon,
        cap: b.cap, twa: b.twa, tws: mPoint.tws, gusts: mPoint.gusts, wdir: mPoint.wdir,
        wave: mPoint.wave, waveDir: mPoint.waveDir, wavePeriod: mPoint.wavePeriod, swell: mPoint.swell, swellDir: mPoint.swellDir, swellPeriod: mPoint.swellPeriod, modeMer: mPoint.modeMer,
        vitesse: b.vitesse, auMoteur: b.auMoteur, attente: Boolean(b.attente), contournement: false
      });
    }
    const capFin = capDeg(dernier.lat, dernier.lon, arrivee.latitude, arrivee.longitude);
    const twaFin = Math.abs(ecartCap(dernier.wdir, capFin));
    const mDernier = evitementMeteo && dernier.meteoEvitement ? dernier.meteoEvitement : dernier;
    const mFin = evitementMeteo
      ? previsionsAuPoint(prev, nbPoints, pasMn, distanceTotale, dernier.t, arrivee.latitude, arrivee.longitude)
      : dernier;
    track.push({
      t: dernier.t, s: dernier.s, lat: dernier.lat, lon: dernier.lon,
      cap: capFin, twa: twaFin, tws: mDernier.tws, gusts: mDernier.gusts, wdir: mDernier.wdir,
      wave: mDernier.wave, waveDir: mDernier.waveDir, wavePeriod: mDernier.wavePeriod, swell: mDernier.swell, swellDir: mDernier.swellDir, swellPeriod: mDernier.swellPeriod, modeMer: mDernier.modeMer,
      vitesse: dernier.vitesse, auMoteur: dernier.auMoteur, attente: Boolean(dernier.attente), contournement: false
    });
    track.push({
      t: dernier.t, s: distanceTotale, lat: arrivee.latitude, lon: arrivee.longitude,
      cap: capFin, twa: twaFin, tws: mFin.tws, gusts: mFin.gusts, wdir: mFin.wdir,
      wave: mFin.wave, waveDir: mFin.waveDir, wavePeriod: mFin.wavePeriod, swell: mFin.swell, swellDir: mFin.swellDir, swellPeriod: mFin.swellPeriod, modeMer: mFin.modeMer,
      vitesse: 0, auMoteur: false, attente: false, contournement: false
    });
    const dureeH = (dernier.t - tDepartMs) / 3600000;
    return {
      methode: "isochrone",
      margeApprocheMn: margeApproche,
      horizonAtteint: false,
      eta: new Date(dernier.t),
      duree_h: dureeH,
      vitesse_moyenne_nd: dureeH > 0 ? dernier.s / dureeH : null,
      track: track,
      bouclesSupprimees: 0,
      raccourcis: 0
    };
  }

  const m0 = previsionsAuPoint(prev, nbPoints, pasMn, 0, tDepartMs, depart.latitude, depart.longitude);
  if (evitementMeteo && depassementsRouges(m0).length > 0) return null;
  const departNoeud = {
    lat: depart.latitude, lon: depart.longitude, t: tDepartMs, step: 0, s: 0,
    cap: capDeg(depart.latitude, depart.longitude, arrivee.latitude, arrivee.longitude),
    twa: 0, tws: m0.tws, gusts: m0.gusts, wdir: m0.wdir,
    wave: m0.wave, waveDir: m0.waveDir, wavePeriod: m0.wavePeriod, swell: m0.swell, swellDir: m0.swellDir, swellPeriod: m0.swellPeriod, modeMer: m0.modeMer,
    vitesse: 0, auMoteur: false, amure: 0, parent: null, cost: 0, meteoEvitement: m0
  };
  if (arriveeAtteinte(departNoeud)) return reconstruire(departNoeud);

  const tas = creerTasAstar();
  const meilleurs = new Map();
  const cleDepart = cle(0, celluleDe(depart.latitude, depart.longitude), 0, departNoeud.cap);
  meilleurs.set(cleDepart, { cost: 0, noeud: departNoeud });
  tas.push({ f: heuristique(departNoeud), cost: 0, cle: cleDepart, noeud: departNoeud });
  let iterations = 0;

  while (tas.taille() > 0 && iterations++ < maxIterations) {
    const element = tas.pop();
    const connu = meilleurs.get(element.cle);
    if (!connu || connu.noeud !== element.noeud || connu.cost !== element.cost) continue;
    const noeud = element.noeud;
    if (arriveeAtteinte(noeud)) return reconstruire(noeud);
    if (noeud.step >= maxPas) continue;
    const m = météo(noeud);
    const capBut = capDeg(noeud.lat, noeud.lon, arrivee.latitude, arrivee.longitude);
    const candidats = [capBut, m.wdir + twaMin, m.wdir - twaMin, noeud.cap, null];
    for (let cap = 0; cap < 360; cap += ISOCHRONE_CAP_PAS_DEG) candidats.push(cap);
    const capsVus = new Set();

    for (const capBrut of candidats) {
      const attente = capBrut === null;
      const evaluation = attente ? {
        cap: noeud.cap, twa: noeud.twa, amure: noeud.amure, auMoteur: false, vitesse: 0
      } : evaluerAllure(m, capBrut, twaMin, vitesseVoileFn, vitesseFn);
      const cap = norm360(evaluation.cap);
      const cleCap = attente ? "attente" : Math.round(cap * 10) / 10;
      if (capsVus.has(cleCap)) continue;
      capsVus.add(cleCap);
      const distPas = evaluation.vitesse * ISOCHRONE_DT_H;
      if (attente ? distPas !== 0 : !(distPas > 0)) continue;
      if (attente && (noeud.s > 0 || modeDepartTerre)) continue;
      const pNext = avancer(noeud.lat, noeud.lon, cap, distPas);
      const cellule = celluleDe(pNext.latitude, pNext.longitude);
      if (cellule < 0) continue;
      if (!prev.grilleMer.couvre(pNext.latitude, pNext.longitude)) continue;
      const premierSegmentLibre = noeud.step === 0 && modeDepartTerre;
      const dansMargeCotiere = modeDepartTerre && masque.estSurTerre(noeud.lat, noeud.lon, margeTerreMn);
      const margeSegment = dansMargeCotiere ? 0 : margeTerreMn;
      if (masque && !premierSegmentLibre && !segmentLibre(noeud.lat, noeud.lon, pNext.latitude, pNext.longitude, masque, margeSegment)) continue;
      const tNext = noeud.t + dtMs;
      const sNext = noeud.s + distPas;
      let mNext = null;
      if (evitementMeteo) {
        mNext = previsionsAuPoint(prev, nbPoints, pasMn, sNext, tNext, pNext.latitude, pNext.longitude);
        if (depassementsRouges(mNext).length > 0) continue;
      }
      const changement = noeud.amure !== 0 && evaluation.amure !== 0 && noeud.amure !== evaluation.amure;
      const rotation = noeud.step === 0 ? 0 : Math.abs(ecartCap(cap, noeud.cap));
      if (estRotationReculInterdite(noeud, pNext, arrivee, rotation, evitementMeteo)) continue;
      const cost = noeud.cost + ISOCHRONE_DT_H + (changement ? PENALITE_VIREMENT_H : 0) +
        rotation * PENALITE_ROTATION_PAR_DEG_H;
      const step = noeud.step + 1;
      const cleSuivant = cle(step, cellule, evaluation.amure, cap);
      const ancien = meilleurs.get(cleSuivant);
      if (ancien && ancien.cost < cost) continue;
      if (ancien && ancien.cost === cost &&
        heuristique(ancien.noeud) <= distanceMn(pNext.latitude, pNext.longitude, arrivee.latitude, arrivee.longitude) / vitesseMax) continue;
      const suivant = {
        lat: pNext.latitude, lon: pNext.longitude, t: tNext, step: step, s: sNext,
        cap: cap, twa: evaluation.twa, tws: m.tws, gusts: m.gusts, wdir: m.wdir,
        wave: m.wave, waveDir: m.waveDir, wavePeriod: m.wavePeriod, swell: m.swell, swellDir: m.swellDir, swellPeriod: m.swellPeriod, modeMer: m.modeMer,
        vitesse: evaluation.vitesse, auMoteur: evaluation.auMoteur, amure: evaluation.amure,
        attente, parent: noeud, cost: cost, meteoEvitement: mNext
      };
      meilleurs.set(cleSuivant, { cost: cost, noeud: suivant });
      tas.push({ f: cost + heuristique(suivant), cost: cost, cle: cleSuivant, noeud: suivant });
    }
  }
  if (diagnostics) {
    diagnostics.iterations = iterations;
    diagnostics.etatsRestants = tas.taille();
    diagnostics.limiteIterationsAtteinte = iterations > maxIterations && tas.taille() > 0;
  }
  return null;
}

// --- DANGERS MÉTÉO & ALERTE SATELLITE (< 160 CARACTÈRES ASCII) ---
const SEUILS = [
{ code: "vent_fort", label: "Vent fort",         variable: "tws",   seuil: 25, unite: "nd" },
{ code: "rafales",   label: "Rafales violentes", variable: "gusts", seuil: 30, unite: "nd" },
{ code: "vagues",    label: "Mer très forte",    variable: "wave",  seuil: 2,  unite: "m"  },
{ code: "houle",     label: "Forte houle",       variable: "swell", seuil: 2,  unite: "m"  }
];
function depassementsRouges(m) {
return SEUILS.filter(function(s) { return typeof m[s.variable] === "number" && m[s.variable] >= s.seuil; });
}
function hauteurMerEffective(m) {
return m.modeMer === "total" ? m.wave : Math.max(m.wave, m.swell);
}
function dangersSurRoute(prev, nbPoints, pasMn, track, tHorizonMs) {
const horizon = horizonPrevision(prev);
const episodes = {};
for (const etape of track) {
if (etape.t < horizon.debutMs || etape.t > tHorizonMs) continue;
const m = previsionsAuPoint(prev, nbPoints, pasMn, etape.s, etape.t, etape.lat, etape.lon);
const heure = new Date(etape.t).toISOString().slice(0, 16);
for (const s of SEUILS) {
const v = m[s.variable];
if (typeof v !== "number" || v < s.seuil) continue;
const e = episodes[s.code];
if (!e) {
episodes[s.code] = {
code: s.code, label: s.label, unite: s.unite, max: v, heureMax: heure,
latitude: etape.lat, longitude: etape.lon, distance_mn: etape.s
};
} else if (v > e.max) {
e.max = v; e.heureMax = heure;
e.latitude = etape.lat; e.longitude = etape.lon; e.distance_mn = etape.s;
}
}
}
return Object.values(episodes).map(function(e) {
return {
code: e.code, label: e.label, unite: e.unite,
max: round(e.max, 1), heureMax: e.heureMax,
latitude: round(e.latitude, 3), longitude: round(e.longitude, 3),
distance_mn: round(e.distance_mn, 0)
};
});
}
function construireAlerteSat(out) {
const hhmm = out.updatedAt.slice(11, 16).replace(":", "") + "Z";
const hdg = out.cap_recommande_deg != null ? String(out.cap_recommande_deg).padStart(3, "0") : "---";
const twa = out.twa_recommande_deg != null ? Math.round(out.twa_recommande_deg) : "-";
const spd = out.vitesse_moyenne_nd != null ? out.vitesse_moyenne_nd.toFixed(1) : "-";
const dtw = out.distance_mn != null ? Math.round(out.distance_mn) : "-";
const eta = out.eta ? out.eta.slice(5, 16).replace("T", " ") + "Z" : "NA";
const age = out.position_age_min != null ? ` AGE${out.position_age_min}M` : "";
const danger = out.dangersRoute && out.dangersRoute.length > 0
? ` WARN:${out.dangersRoute[0].code.slice(0, 4).toUpperCase()}${out.dangersRoute[0].max}`
: "";
return `RTG ${hhmm} HDG${hdg} TWA${twa} ${spd}kt D${dtw}NM ETA ${eta}${age}${danger}`
    .replace(/[^\x20-\x7E]/g, "").slice(0, 160);
}
function previsionAuWaypoint(prev, nbPoints, pasMn, distanceTotale, eta, arrivee) {
  if (!eta || !arrivee || !estDansHorizon(prev, eta.getTime())) return null;
  const cible = eta.getTime();
  const m = previsionsAuPoint(
    prev, nbPoints, pasMn, distanceTotale, cible, arrivee.latitude, arrivee.longitude
  );
  return {
    time: new Date(cible).toISOString().slice(0, 16),
    wind_speed_kn: m.tws,
    wind_direction: m.wdir,
    wind_gusts_kn: m.gusts,
    wave_height_m: m.wave,
    wave_period_s: round(m.wavePeriod, 1),
    swell_height_m: m.swell,
    swell_period_s: round(m.swellPeriod, 1),
    mode_mer: m.modeMer,
  };
}
function round(value, digits) {
if (typeof value !== "number" || Number.isNaN(value)) return null;
const factor = 10 ** digits;
return Math.round(value * factor) / factor;
}
// --- GPX DE LA TRAJECTOIRE SIMULÉE ---
function xmlEscape(s) {
return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function extensionsMetadata(horizon) {
if (!horizon) return "";
const extensions = [];
if (Number.isFinite(horizon.debutMs)) extensions.push('<rtx:horizon_debut>' + new Date(horizon.debutMs).toISOString() + '</rtx:horizon_debut>');
if (Number.isFinite(horizon.finMs)) extensions.push('<rtx:horizon_fin>' + new Date(horizon.finMs).toISOString() + '</rtx:horizon_fin>');
if (typeof horizon.routeComplete === "boolean") extensions.push('<rtx:route_complete>' + (horizon.routeComplete ? "1" : "0") + '</rtx:route_complete>');
if (typeof horizon.horizonAtteint === "boolean") extensions.push('<rtx:horizon_atteint>' + (horizon.horizonAtteint ? "1" : "0") + '</rtx:horizon_atteint>');
if (typeof horizon.positionPerimee === "boolean") extensions.push('<rtx:position_perimee>' + (horizon.positionPerimee ? "1" : "0") + '</rtx:position_perimee>');
if (Number.isFinite(horizon.positionAgeMin)) extensions.push('<rtx:position_age_min>' + horizon.positionAgeMin + '</rtx:position_age_min>');
if (horizon.runId) extensions.push('<rtx:run_id>' + xmlEscape(horizon.runId) + '</rtx:run_id>');
if (horizon.donneesRunId) extensions.push('<rtx:donnees_run_id>' + xmlEscape(horizon.donneesRunId) + '</rtx:donnees_run_id>');
if (horizon.erreur) extensions.push('<rtx:erreur>' + xmlEscape(horizon.erreur) + '</rtx:erreur>');
return extensions.length > 0 ? '<extensions>' + extensions.join("") + '</extensions>' : "";
}
function fabriquerGpx(titre, segments, horizon = null) {
  const pts = segments.map(function(e) {
    const cap = norm360(e.cap);
    return '    <trkpt lat="' + e.lat.toFixed(4) + '" lon="' + e.lon.toFixed(4) + '">' +
      '<time>' + new Date(e.t).toISOString() + '</time>' +
      '<extensions>' +
      '<rtx:cap>' + Math.round(cap) + '</rtx:cap>' +
      '<rtx:twa>' + Math.round(e.twa) + '</rtx:twa>' +
      '<rtx:vent_nd>' + (Math.round(e.tws * 10) / 10) + '</rtx:vent_nd>' +
      (typeof e.wdir === "number" ? '<rtx:vent_dir_deg>' + Math.round(e.wdir) + '</rtx:vent_dir_deg>' : '') +
      (typeof e.gusts === "number" ? '<rtx:rafales_nd>' + (Math.round(e.gusts * 10) / 10) + '</rtx:rafales_nd>' : '') +
      '<rtx:vitesse_nd>' + (Math.round(e.vitesse * 100) / 100) + '</rtx:vitesse_nd>' +
      (typeof e.auMoteur === "boolean" ? '<rtx:moteur>' + (e.auMoteur ? "1" : "0") + '</rtx:moteur>' : '') +
      (e.modeMer === "total" ? '<rtx:mode_mer>total</rtx:mode_mer>' : '') +
      (typeof e.wave === "number" ? '<rtx:vagues_m>' + (Math.round(e.wave * 10) / 10) + '</rtx:vagues_m>' : '') +
      (typeof e.waveDir === "number" ? '<rtx:dir_vagues_deg>' + Math.round(e.waveDir) + '</rtx:dir_vagues_deg>' : '') +
      (Number.isFinite(e.wavePeriod) ? '<rtx:periode_vagues_s>' + (Math.round(e.wavePeriod * 10) / 10) + '</rtx:periode_vagues_s>' : '') +
      (typeof e.swell === "number" ? '<rtx:houle_m>' + (Math.round(e.swell * 10) / 10) + '</rtx:houle_m>' : '') +
      (typeof e.swellDir === "number" ? '<rtx:dir_houle_deg>' + Math.round(e.swellDir) + '</rtx:dir_houle_deg>' : '') +
      (Number.isFinite(e.swellPeriod) ? '<rtx:periode_houle_s>' + (Math.round(e.swellPeriod * 10) / 10) + '</rtx:periode_houle_s>' : '') +
      (e.attente ? '<rtx:attente>1</rtx:attente>' : '') +
      (e.contournement ? '<rtx:contournement>1</rtx:contournement>' : '') +
      '</extensions></trkpt>';
  }).join("\n");
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="routage.js (voilier-cocody/mes-traces-gpx)" ' +
    'xmlns="http://www.topografix.com/GPX/1/1" ' +
    'xmlns:rtx="https://github.com/voilier-cocody/mes-traces-gpx/routage" ' +
    'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
    'xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">\n' +
    '<metadata><name>' + xmlEscape(titre) + '</name><time>' + new Date().toISOString() + '</time>' +
    extensionsMetadata(horizon) +
    '</metadata>\n' +
    '<trk><name>' + xmlEscape(titre) + '</name><trkseg>\n' + (pts || '    <!-- aucun segment -->') + '\n  </trkseg></trk>\n</gpx>\n';
}
function ecrireGpx(titre, segments, horizon = null, fichier = gpxFile) {
fs.mkdirSync(path.dirname(fichier), { recursive: true });
fs.writeFileSync(fichier, fabriquerGpx(titre, segments, horizon));
}
// --- PROGRAMME PRINCIPAL ---
async function calculerRoutage() {
const position = lireJson(positionFile);
if (!position || typeof position.latitude !== "number" || typeof position.longitude !== "number") {
console.error("Erreur : position.json ne contient pas de coordonnées valides.");
process.exit(1);
}
const destination = lireDestination();
if (!destination) {
const updatedAt = new Date().toISOString();
fs.writeFileSync(routageFile, JSON.stringify({ updatedAt, active: false, type_route: "classique" }, null, 2));
fs.writeFileSync(routageEvitementFile, JSON.stringify({ updatedAt, active: false, type_route: "evitement" }, null, 2));
ecrireGpx("Aucun routage actif", []);
ecrireGpx("Aucun routage d'évitement actif", [], null, gpxEvitementFile);
console.log(`Aucun waypoint d'arrivée actif : routages classique et évitement ${MODELE_METEO} marqués inactifs.`);
process.exit(0);
}
const maintenantMs = Date.now();
const positionAgeMin = extraireAgePositionMin(position, maintenantMs);
const depart = { latitude: position.latitude, longitude: position.longitude };
const arrivee = { latitude: destination.latitude, longitude: destination.longitude };
const rayonArriveeMn = typeof destination.rayonArrivee_mn === "number" && destination.rayonArrivee_mn > 0
? destination.rayonArrivee_mn : 5;
const distanceTotale = distanceMn(depart.latitude, depart.longitude, arrivee.latitude, arrivee.longitude);
const capInitial = capDeg(depart.latitude, depart.longitude, arrivee.latitude, arrivee.longitude);
const route = [];
for (let k = 0; k < ECHANTILLONS_ROUTE; k++) {
route.push(pointRoute(depart, arrivee, k / (ECHANTILLONS_ROUTE - 1)));
}
const pasMn = distanceTotale / (ECHANTILLONS_ROUTE - 1);
const grille = lireGrilleVent(maintenantMs);
let prev;
try {
prev = await previsionsRoute(route, grille, maintenantMs);
} catch (error) {
console.error("Impossible de récupérer les prévisions sur la route :", error.message);
process.exit(1);
}
const horizon = horizonPrevision(prev);
if (!estDansHorizon(prev, maintenantMs)) {
throw new Error("L'instant de départ est hors de l'horizon de prévision");
}
const polaire = lirePolaire();
const tHorizonMs = horizon.finMs;
const twaMin = polaire && typeof polaire.twaMinimum_deg === "number" ? polaire.twaMinimum_deg : 30;
let mode, vitesseFn, vitesseVoileFn;
if (polaire) {
mode = "polaire";
vitesseVoileFn = function(m, twa) {
return polarVitesse(polaire, m.tws, twa) *
coefAjustementPolaire(polaire) *
penaliteMer(polaire, hauteurMerEffective(m), twa);
};
vitesseFn = function(m, twa) {
const v = vitesseVoileFn(m, twa);
return v < SEUIL_MOTEUR_ND ? VITESSE_MOTEUR_ND : v;
};
} else {
mode = "vitesse_constante";
const v = typeof destination.vitesseEstimee_nd === "number" && destination.vitesseEstimee_nd > 0
? destination.vitesseEstimee_nd : VITESSE_CONSTANTE_DEFAUT_ND;
vitesseFn = function() { return v; };
vitesseVoileFn = function() { return v; };
console.warn("polaire.json absente ou invalide : ETA à vitesse constante (" + v + " nd).");
}
const masque = combinerMasqueMer(construireMasqueTerre(), prev.grilleMer);
const margeTerreMn = typeof destination.margeTerre_mn === "number" && destination.margeTerre_mn >= 0
? destination.margeTerre_mn : MARGE_TERRE_DEFAUT_MN;
if (masque) {
console.log(`Masque terre : grille raster ${masque.resDeg}°, marge de sécurité ${margeTerreMn} mn.`);
} else {
console.warn("routage/masque-terre.json absent : routage sans contournement d'obstacles.");
}
if (masque && masque.estSurTerre(depart.latitude, depart.longitude, 0)) {
console.warn("Position de départ sur terre : premier segment libre et marge réduite jusqu’à la sortie côtière (mode développement).");
}
if (masque && masque.estSurTerre(arrivee.latitude, arrivee.longitude, 0)) {
console.warn("Destination sur le masque de terre : le segment final dans le rayon d’arrivée est exempté (mode développement).");
}
const vitesseMaxNd = polaire
? Math.max(VITESSE_MOTEUR_ND, ...polaire.vitesses_nd.flat().map(function(v) { return v * coefAjustementPolaire(polaire); }))
: Math.max(VITESSE_MOTEUR_ND, vitesseFn({}, 0));
const parametresRoutage = [
depart, arrivee, maintenantMs, prev, ECHANTILLONS_ROUTE, pasMn,
distanceTotale, vitesseFn, vitesseVoileFn, twaMin, rayonArriveeMn, masque, margeTerreMn, vitesseMaxNd
];
const diagnosticsClassique = {};
const sim = routageIsochrone(...parametresRoutage, false, { diagnostics: diagnosticsClassique });
if (!sim && diagnosticsClassique.limiteIterationsAtteinte) {
throw new Error(`Limite de ${diagnosticsClassique.maxIterations} itérations A* atteinte avant de trouver un routage`);
}
if (!sim) throw new Error("Aucun routage isochrone sûr ne rejoint la destination dans l’horizon de prévision");
const dangersClassiques = dangersSurRoute(prev, ECHANTILLONS_ROUTE, pasMn, sim.track, tHorizonMs);
const reutiliseClassique = dangersClassiques.length === 0;
let simEvitement = sim;
let detailErreurEvitement = null;
const diagnosticsEvitement = {};
if (!reutiliseClassique) {
try {
simEvitement = routageIsochrone(...parametresRoutage, true, { diagnostics: diagnosticsEvitement });
} catch (error) {
simEvitement = null;
detailErreurEvitement = error.message;
}
}
const dernierHorizon = new Date(tHorizonMs);
const updatedAt = new Date(maintenantMs).toISOString();
const runId = process.env.GITHUB_RUN_ID || null;
const ventRunId = prev.grille ? prev.grille.runId : runId;
const merRunId = prev.grilleMer.runId;
const ventUpdatedAt = prev.grille ? prev.grille.updatedAt : updatedAt;
const merUpdatedAt = prev.grilleMer.updatedAt;
const donneesEnCache = Boolean(runId) && (ventRunId !== runId || merRunId !== runId);
function construireResultat(simulation, typeRoute, dangersRoute) {
const eta = simulation.eta;
const premierPas = simulation.track.length > 0 ? simulation.track[0] : null;
const out = {
updatedAt,
runId,
vent_run_id: ventRunId,
mer_run_id: merRunId,
vent_updated_at: ventUpdatedAt,
mer_updated_at: merUpdatedAt,
donnees_en_cache: donneesEnCache,
active: true,
type_route: typeRoute,
evitement_meteo: typeRoute === "evitement",
route_complete: Boolean(eta),
horizon_atteint: simulation.horizonAtteint === true,
horizon_prevision: {
debut: new Date(horizon.debutMs).toISOString(),
fin: new Date(horizon.finMs).toISOString()
},
mode: mode,
mode_mer: prev.grilleMer.modeMer,
methode_routage: simulation.methode,
marge_approche_mn: simulation.margeApprocheMn,
destination: {
nom: typeof destination.nom === "string" ? destination.nom : null,
latitude: arrivee.latitude,
longitude: arrivee.longitude,
rayonArrivee_mn: rayonArriveeMn
},
depuis: { latitude: depart.latitude, longitude: depart.longitude },
position_age_min: positionAgeMin,
position_perimee: positionEstPerimee(positionAgeMin),
position_max_age_min: POSITION_MAX_AGE_MIN,
distance_mn: round(distanceTotale, 1),
cap_deg: round(capInitial, 0),
cap_recommande_deg: premierPas ? round(norm360(premierPas.cap), 0) : round(capInitial, 0),
twa_recommande_deg: premierPas ? round(premierPas.twa, 0) : null,
eta: eta ? eta.toISOString() : null,
eta_dans_prevision: eta ? eta <= dernierHorizon : false,
duree_h: round(simulation.duree_h, 1),
vitesse_moyenne_nd: round(simulation.vitesse_moyenne_nd, 2),
dangersRoute: dangersRoute,
previsionArrivee: previsionAuWaypoint(prev, ECHANTILLONS_ROUTE, pasMn, distanceTotale, eta, arrivee)
};
if (typeRoute === "evitement") out.seuils_rouges = SEUILS;
out.alerte_sat = construireAlerteSat(out);
return out;
}
function publierResultat(out, simulation, fichierJson, fichierGpx) {
const segments = [];
for (let k = 0; k < simulation.track.length; k += ECHANTILLON_TRAJECTOIRE_H) {
const groupe = simulation.track.slice(k, k + ECHANTILLON_TRAJECTOIRE_H);
const e = groupe[0];
segments.push(Object.assign({}, e, { contournement: groupe.some(function(g) { return g.contournement; }) }));
}
const label = out.type_route === "evitement" ? "Routage d'évitement" : "Routage";
ecrireGpx(
label + " vers " + (out.destination.nom || "waypoint") + " — ETA " + (out.eta || "inconnue"),
segments,
{
debutMs: horizon.debutMs,
finMs: horizon.finMs,
routeComplete: Boolean(out.eta),
horizonAtteint: simulation.horizonAtteint === true,
positionPerimee: positionEstPerimee(positionAgeMin),
positionAgeMin: positionAgeMin,
runId,
donneesRunId: ventRunId
},
fichierGpx
);
fs.writeFileSync(fichierJson, JSON.stringify(out, null, 2));
console.log(
`${label} [${mode}/${out.methode_routage}] vers ${out.destination.nom || "waypoint"} : ` +
    `${out.distance_mn} mn, cap barre ${out.cap_recommande_deg}° (ortho ${out.cap_deg}°), ` +
    (out.eta ? `ETA ${out.eta} (${out.duree_h} h à ${out.vitesse_moyenne_nd} nd)` : "ETA hors horizon") +
    ` | dangers: ${out.dangersRoute.length} | SAT: ${out.alerte_sat}`
  );
}
const outClassique = construireResultat(sim, "classique", dangersClassiques);
publierResultat(outClassique, sim, routageFile, gpxFile);
let dangersEvitement = [];
let codeErreurEvitement = diagnosticsEvitement.limiteIterationsAtteinte ? "limite_iterations" : "aucune_route_sure";
if (diagnosticsEvitement.limiteIterationsAtteinte && !detailErreurEvitement) {
detailErreurEvitement = `Limite de ${diagnosticsEvitement.maxIterations} itérations atteinte avec ${diagnosticsEvitement.etatsRestants} états encore en file.`;
}
if (simEvitement) {
dangersEvitement = dangersSurRoute(prev, ECHANTILLONS_ROUTE, pasMn, simEvitement.track, tHorizonMs);
if (dangersEvitement.length > 0) {
codeErreurEvitement = "evitement_invalide";
detailErreurEvitement = "La route reconstruite contient " + dangersEvitement.length + " danger(s) rouge(s).";
simEvitement = null;
dangersEvitement = [];
}
}
if (simEvitement) {
const outEvitement = construireResultat(simEvitement, "evitement", dangersEvitement);
outEvitement.reutilise_routage_classique = reutiliseClassique;
publierResultat(outEvitement, simEvitement, routageEvitementFile, gpxEvitementFile);
} else {
const limiteIterations = codeErreurEvitement === "limite_iterations";
const messageEvitement = limiteIterations
? "La recherche d'évitement a atteint sa limite d'itérations ; l'existence d'une route sûre reste indéterminée."
: "Aucune route d'évitement ne respecte les seuils rouges dans l'horizon de prévision.";
const outEvitement = Object.assign({}, outClassique, {
active: false,
type_route: "evitement",
evitement_meteo: true,
route_complete: false,
cap_recommande_deg: null,
twa_recommande_deg: null,
eta: null,
eta_dans_prevision: false,
duree_h: null,
vitesse_moyenne_nd: null,
dangersRoute: [],
previsionArrivee: null,
erreur: codeErreurEvitement,
message: messageEvitement,
detail_erreur: detailErreurEvitement,
reutilise_routage_classique: false,
seuils_rouges: SEUILS
});
outEvitement.alerte_sat = ((limiteIterations ? "RTG EVITEMENT INDETERMINE " : "RTG EVITEMENT IMPOSSIBLE ") + MODELE_METEO + " " + updatedAt)
.replace(/[^\x20-\x7E]/g, "").slice(0, 160);
fs.writeFileSync(routageEvitementFile, JSON.stringify(outEvitement, null, 2));
ecrireGpx(limiteIterations ? "Routage d'évitement indéterminé" : "Aucun routage d'évitement sûr", [], {
debutMs: horizon.debutMs,
finMs: horizon.finMs,
routeComplete: false,
horizonAtteint: false,
positionPerimee: positionEstPerimee(positionAgeMin),
positionAgeMin: positionAgeMin,
runId,
donneesRunId: ventRunId,
erreur: messageEvitement + (detailErreurEvitement ? " " + detailErreurEvitement : "")
}, gpxEvitementFile);
console.warn(messageEvitement + (detailErreurEvitement ? " Détail : " + detailErreurEvitement : ""));
}
process.exit(0);
}
if (require.main === module) {
calculerRoutage().catch(function(error) {
console.error("Erreur lors du calcul de routage :", error.message);
process.exit(1);
});
}

module.exports = {
construireMasqueTerre,
fabriquerGpx,
polarVitesse,
previsionsAuPoint,
estDonneeFraiche,
timesCouvrentInstant,
horizonPrevision,
estDansHorizon,
routageIsochrone,
estRotationReculInterdite,
positionEstPerimee,
POSITION_MAX_AGE_MIN,
grilleVentValide,
grilleMerValide,
lireGrilleVent,
lireGrilleMer,
combinerMasqueMer,
previsionsRoute,
estSourceNoaa,
fichierMerPourSource,
previsionAuWaypoint,
dangersSurRoute,
hauteurMerEffective,
};
