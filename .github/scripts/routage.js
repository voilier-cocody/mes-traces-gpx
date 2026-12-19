const fs = require("fs");
const path = require("path");

const positionFile = path.join(__dirname, "../../position.json");
const destinationFile = path.join(__dirname, "../../destination.json");
const polaireFile = path.join(__dirname, "../../polaire.json");
const MODELE_METEO = process.env.MODELE_METEO || "gfs_seamless"; // modèle Open-Meteo (passé par meteo.yml)
const routageFile = path.join(__dirname, `../../routage-${MODELE_METEO}.json`);
// GPX de la trajectoire simulée, dans un sous-dossier : la carte publique ne
// charge que les .gpx à la racine du dépôt, le routage reste donc privé.
const gpxFile = path.join(__dirname, `../../routage/routage-${MODELE_METEO}.gpx`);
// Grille de vent du même modèle, écrite par vent.js juste avant : le routage
// s'appuie dessus (mêmes prévisions que les particules de la carte).
const grilleVentFile = path.join(__dirname, `../../vent-${MODELE_METEO}.json`);
// Prévisions marine le long de la route, écrites par mer.js (mer.json) : la mer ne
// dépend pas du modèle météo, un seul fichier suffit pour les 3 routages.
const merFile = path.join(__dirname, "../../mer.json");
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
const OPTIMISATION_TRACE = false;

// Paramètres du routeur isochrone (compromis précision / temps runner GitHub)
const ISOCHRONE_ACTIF = true;
const ISOCHRONE_MAX_H = FORECAST_DAYS * 24;
const ISOCHRONE_SECTEURS = 180; // résolution angulaire de 2° autour du départ
const PENALITE_VIREMENT_H = 0.08; // ~5 min équivalentes par changement d'amure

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
function segmentLibre(lat1, lon1, lat2, lon2, masque, margeMn) {
if (!masque) return true;
const dist = distanceMn(lat1, lon1, lat2, lon2);
if (dist <= 0) return !masque.estSurTerre(lat1, lon1, margeMn);
const cap = capDeg(lat1, lon1, lat2, lon2);
const pas = Math.max(1.5, Math.min(3, dist / 3));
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
function parseTimeUtcMs(t) {
const s = String(t);
return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + "Z");
}
const AGE_MAX_DONNEES_MS = 6 * 60 * 60 * 1000;
function estDonneeFraiche(data, maintenantMs = Date.now(), runId = process.env.GITHUB_RUN_ID || "") {
if (!data || typeof data.updatedAt !== "string") return false;
const updatedMs = Date.parse(data.updatedAt);
if (!Number.isFinite(updatedMs)) return false;
const ageMs = maintenantMs - updatedMs;
return ageMs >= -300000 && ageMs <= AGE_MAX_DONNEES_MS && (!runId || data.runId === runId);
}
function timesCouvrentInstant(timesMs, maintenantMs) {
if (!Array.isArray(timesMs) || timesMs.length < 2 || !timesMs.every((t) => Number.isFinite(t))) return false;
for (let i = 1; i < timesMs.length; i++) {
if (timesMs[i] <= timesMs[i - 1]) return false;
}
return timesMs[0] <= maintenantMs && timesMs[timesMs.length - 1] >= maintenantMs;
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
function grilleVentValide(g, maintenantMs = Date.now(), runId = process.env.GITHUB_RUN_ID || "") {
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
function lireGrilleVent(maintenantMs = Date.now(), data = lireJson(grilleVentFile), runId = process.env.GITHUB_RUN_ID || "") {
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
function merValide(m, points, maintenantMs = Date.now(), runId = process.env.GITHUB_RUN_ID || "") {
if (!m || !Array.isArray(m.times) || !Array.isArray(m.points) ||
!Array.isArray(m.wind_wave_height) || !Array.isArray(m.wind_wave_direction) ||
!Array.isArray(m.swell_wave_height) || !Array.isArray(m.swell_wave_direction) ||
m.points.length !== points.length || m.wind_wave_height.length !== points.length ||
m.wind_wave_direction.length !== points.length || m.swell_wave_height.length !== points.length ||
m.swell_wave_direction.length !== points.length ||
!estDonneeFraiche(m, maintenantMs, runId) ||
!timesCouvrentInstant(m.times.map(parseTimeUtcMs), maintenantMs)) return false;
const p0 = m.points[0], pN = m.points[m.points.length - 1];
const a = points[0], b = points[points.length - 1];
return p0 && pN && a && b &&
Math.abs(p0.latitude - a.latitude) < 1e-3 && Math.abs(p0.longitude - a.longitude) < 1e-3 &&
Math.abs(pN.latitude - b.latitude) < 1e-3 && Math.abs(pN.longitude - b.longitude) < 1e-3;
}
function lireMer(points, maintenantMs = Date.now()) {
const m = lireJson(merFile);
if (!merValide(m, points, maintenantMs)) return null;
return {
time: m.times,
wind_wave_height: m.wind_wave_height,
wind_wave_direction: m.wind_wave_direction,
swell_wave_height: m.swell_wave_height,
swell_wave_direction: m.swell_wave_direction
};
}
async function previsionsRoute(points, grille, maintenantMs = Date.now()) {
const lats = points.map(function(p) { return p.latitude.toFixed(4); }).join(",");
const lons = points.map(function(p) { return p.longitude.toFixed(4); }).join(",");
if (grille && points.some((p) => !grille.couvre(p.latitude, p.longitude))) {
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
const mer = lireMer(points, maintenantMs);
let m;
if (mer) {
m = mer;
} else {
console.warn("mer.json absent, périmé ou route différente : repli sur l'API marine (sans models).");
const commonMer = `latitude=${lats}&longitude=${lons}&timezone=UTC&forecast_days=${FORECAST_DAYS}`;
const marine = await getJson(
`https://marine-api.open-meteo.com/v1/marine?${commonMer}` +
    `&hourly=wind_wave_height,wind_wave_direction,swell_wave_height,swell_wave_direction`
);
m = normaliser(marine, ["wind_wave_height", "wind_wave_direction", "swell_wave_height", "swell_wave_direction"]);
}
return {
times: f.time,
grille: grille || null,
forecast: {
wind_speed_10m: f.wind_speed_10m,
wind_direction_10m: f.wind_direction_10m,
wind_gusts_10m: f.wind_gusts_10m
},
marine: {
wind_wave_height: m.wind_wave_height,
wind_wave_direction: m.wind_wave_direction,
swell_wave_height: m.swell_wave_height,
swell_wave_direction: m.swell_wave_direction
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
return {
tws: tws,
wdir: wdir,
gusts: gusts,
wave: valeurPoint(prev.marine.wind_wave_height, i, f, j, g),
waveDir: prev.marine.wind_wave_direction ? anglePoint(prev.marine.wind_wave_direction, i, f, j, g) : null,
swell: valeurPoint(prev.marine.swell_wave_height, i, f, j, g),
swellDir: prev.marine.swell_wave_direction ? anglePoint(prev.marine.swell_wave_direction, i, f, j, g) : null
};
}
// --- ROUTEUR ISOCHRONE DÉPENDANT DU TEMPS ---
function routageIsochrone(depart, arrivee, tDepartMs, prev, nbPoints, pasMn, distanceTotale, vitesseFn, vitesseVoileFn, twaMin, rayonArriveeMn, masque, margeTerreMn) {
if (!ISOCHRONE_ACTIF) return null;
const horizon = horizonPrevision(prev);
const debut = {
lat: depart.latitude,
lon: depart.longitude,
t: tDepartMs,
s: 0,
cap: capDeg(depart.latitude, depart.longitude, arrivee.latitude, arrivee.longitude),
twa: 0,
tws: 0,
gusts: 0,
wdir: 0,
wave: 0,
waveDir: null,
swell: 0,
swellDir: null,
vitesse: 0,
amure: 0,
penaliteH: 0,
contournement: false,
parent: null
};
let front = [debut];
let meilleurArrivee = null;
const maxPas = Math.max(0, Math.min(ISOCHRONE_MAX_H, HORIZON_SIMULATION_H, Math.floor((horizon.finMs - tDepartMs) / 3600000)));
for (let step = 0; step < maxPas && front.length > 0; step++) {
const t = tDepartMs + step * 3600000;
const secteurs = new Array(ISOCHRONE_SECTEURS).fill(null);
for (const noeud of front) {
const restant = distanceMn(noeud.lat, noeud.lon, arrivee.latitude, arrivee.longitude);
const sEst = Math.max(0, distanceTotale - restant);
const m = previsionsAuPoint(prev, nbPoints, pasMn, sEst, t, noeud.lat, noeud.lon);
const capBut = capDeg(noeud.lat, noeud.lon, arrivee.latitude, arrivee.longitude);
// Éventail de caps autour du but + bords de près optimaux
const candidats = [
capBut,
m.wdir + twaMin,
m.wdir - twaMin
];
for (let delta = -120; delta <= 120; delta += 15) {
if (delta !== 0) candidats.push(capBut + delta);
}
for (const capBrut of candidats) {
const evalA = evaluerAllure(m, capBrut, twaMin, vitesseVoileFn, vitesseFn);
const distPas = evalA.vitesse * PAS_SIMULATION_H;
const pNext = avancer(noeud.lat, noeud.lon, evalA.cap, distPas);
const presDuDepart = step === 0 && masque && masque.estSurTerre(noeud.lat, noeud.lon, 0);
if (!presDuDepart && !segmentLibre(noeud.lat, noeud.lon, pNext.latitude, pNext.longitude, masque, margeTerreMn)) {
continue;
}
const changementAmure = noeud.amure !== 0 && evalA.amure !== 0 && noeud.amure !== evalA.amure;
const penaliteH = noeud.penaliteH + (changementAmure ? PENALITE_VIREMENT_H : 0);
const suivant = {
lat: pNext.latitude,
lon: pNext.longitude,
t: t + PAS_SIMULATION_H * 3600000,
s: noeud.s + distPas,
cap: evalA.cap,
twa: evalA.twa,
tws: m.tws,
gusts: m.gusts,
wdir: m.wdir,
wave: m.wave,
waveDir: m.waveDir,
swell: m.swell,
swellDir: m.swellDir,
vitesse: evalA.vitesse,
auMoteur: evalA.auMoteur,
amure: evalA.amure,
penaliteH: penaliteH,
contournement: Math.abs(ecartCap(evalA.cap, capBut)) > 45,
parent: noeud
};
if (suivant.t > horizon.finMs) continue;
const distArr = distanceMn(pNext.latitude, pNext.lon, arrivee.latitude, arrivee.longitude);
if (distArr <= rayonArriveeMn) {
const score = (suivant.t - tDepartMs) / 3600000 + penaliteH + distArr / Math.max(1, evalA.vitesse);
if (!meilleurArrivee || score < meilleurArrivee.score) {
meilleurArrivee = { noeud: suivant, score: score };
}
continue;
}
const azimut = capDeg(depart.latitude, depart.longitude, pNext.latitude, pNext.longitude);
const idx = Math.floor((azimut / 360) * ISOCHRONE_SECTEURS) % ISOCHRONE_SECTEURS;
const distDepuisDepart = distanceMn(depart.latitude, depart.longitude, pNext.latitude, pNext.longitude);
// Critère d'élagage : progression vers la cible + distance parcourue - pénalité de virement
const gain = (distanceTotale - distArr) + 0.15 * distDepuisDepart - penaliteH * 5;
if (!secteurs[idx] || gain > secteurs[idx].gain) {
secteurs[idx] = { noeud: suivant, gain: gain };
}
}
}
if (meilleurArrivee) break;
front = secteurs.filter(Boolean).map(function(x) { return x.noeud; });
}
if (!meilleurArrivee) return null;
const chaine = [];
for (let cur = meilleurArrivee.noeud; cur; cur = cur.parent) {
chaine.push(cur);
}
chaine.reverse();
const track = [];
for (let k = 0; k < chaine.length - 1; k++) {
const a = chaine[k];
const b = chaine[k + 1];
track.push({
t: a.t,
s: b.s - b.vitesse * PAS_SIMULATION_H,
lat: a.lat,
lon: a.lon,
cap: b.cap,
twa: b.twa,
tws: b.tws,
gusts: b.gusts,
wdir: b.wdir,
wave: b.wave,
waveDir: b.waveDir,
swell: b.swell,
swellDir: b.swellDir,
vitesse: b.vitesse,
auMoteur: b.auMoteur,
contournement: b.contournement
});
}
const dernier = meilleurArrivee.noeud;
const mf = previsionsAuPoint(prev, nbPoints, pasMn, distanceTotale, dernier.t, arrivee.latitude, arrivee.longitude);
const capFin = capDeg(dernier.lat, dernier.lon, arrivee.latitude, arrivee.longitude);
track.push({
t: dernier.t,
s: dernier.s,
lat: arrivee.latitude,
lon: arrivee.longitude,
cap: capFin,
twa: Math.abs(ecartCap(mf.wdir, capFin)),
tws: mf.tws,
gusts: mf.gusts,
wdir: mf.wdir,
wave: mf.wave,
waveDir: mf.waveDir,
swell: mf.swell,
swellDir: mf.swellDir,
vitesse: 0,
auMoteur: false,
contournement: false
});
const eta = new Date(dernier.t);
const dureeH = (eta.getTime() - tDepartMs) / 3600000;
return {
methode: "isochrone",
horizonAtteint: false,
eta: eta,
duree_h: dureeH,
vitesse_moyenne_nd: dureeH > 0 ? dernier.s / dureeH : null,
track: track,
bouclesSupprimees: 0,
raccourcis: 0
};
}
// --- REPLI : CHAMP DE VENT + DIJKSTRA ALIGNÉ + SIMULATION ---
async function construireChampVent(depart, arrivee, tDepartMs, grille) {
if (grille) {
return {
ventEn: function(lat, lon) { return grille.ventAuTemps(lat, lon, tDepartMs); }
};
}
const marge = 2;
const latMin = Math.min(depart.latitude, arrivee.latitude) - marge;
const latMax = Math.max(depart.latitude, arrivee.latitude) + marge;
const lonMin = Math.min(depart.longitude, arrivee.longitude) - marge;
const lonMax = Math.max(depart.longitude, arrivee.longitude) + marge;
const res = 0.3;
const nLat = Math.ceil((latMax - latMin) / res) + 1;
const nLon = Math.ceil((lonMax - lonMin) / res) + 1;
const pts = [];
for (let i = 0; i < nLat; i++) {
for (let j = 0; j < nLon; j++) {
pts.push([+(latMin + i * res).toFixed(4), +(lonMin + j * res).toFixed(4)]);
}
}
const tws = new Float64Array(pts.length).fill(8);
const wdir = new Float64Array(pts.length).fill(0);
for (let b = 0; b < pts.length; b += 400) {
const chunk = pts.slice(b, b + 400);
const url = "https://api.open-meteo.com/v1/forecast?latitude=" +
chunk.map(function(p) { return p[0]; }).join(",") +
"&longitude=" + chunk.map(function(p) { return p[1]; }).join(",") +
`&timezone=UTC&forecast_days=${FORECAST_DAYS}&models=${MODELE_METEO}&hourly=wind_speed_10m,wind_direction_10m&wind_speed_unit=kn`;
const j = await getJson(url);
if (j && j.error) throw new Error("API vent : " + (j.reason || "erreur"));
const parPoint = Array.isArray(j) ? j : [j];
for (let k = 0; k < chunk.length; k++) {
const h = parPoint[k] && parPoint[k].hourly;
if (h && Array.isArray(h.wind_speed_10m) && h.wind_speed_10m.length > 0) {
tws[b + k] = h.wind_speed_10m[0];
wdir[b + k] = h.wind_direction_10m[0];
}
}
}
return {
ventEn: function(lat, lon) {
const i = Math.min(nLat - 1, Math.max(0, Math.round((lat - latMin) / res)));
const j = Math.min(nLon - 1, Math.max(0, Math.round((lon - lonMin) / res)));
return { tws: tws[i * nLon + j], wdir: wdir[i * nLon + j] };
}
};
}
function cheminGrille(depart, arrivee, masque, margeMn, champ, twaMin, vitesseVoileFn, vitesseFn) {
const marge = 2;
const latMin = Math.min(depart.latitude, arrivee.latitude) - marge;
const latMax = Math.max(depart.latitude, arrivee.latitude) + marge;
const lonMin = Math.min(depart.longitude, arrivee.longitude) - marge;
const lonMax = Math.max(depart.longitude, arrivee.longitude) + marge;
const res = 0.15;
const nLat = Math.ceil((latMax - latMin) / res) + 1;
const nLon = Math.ceil((lonMax - lonMin) / res) + 1;
const N = nLat * nLon;
const bloque = new Uint8Array(N);
for (let i = 0; i < nLat; i++) {
for (let j = 0; j < nLon; j++) {
if (masque.estSurTerre(latMin + i * res, lonMin + j * res, margeMn)) bloque[i * nLon + j] = 1;
}
}
const celluleDe = function(lat, lon) {
const i = Math.min(nLat - 1, Math.max(0, Math.round((lat - latMin) / res)));
const j = Math.min(nLon - 1, Math.max(0, Math.round((lon - lonMin) / res)));
return i * nLon + j;
};
const plusProcheLibre = function(c0) {
if (!bloque[c0]) return c0;
let best = -1, bestD = Infinity;
for (let c = 0; c < N; c++) {
if (bloque[c]) continue;
const i = Math.floor(c / nLon), j = c % nLon;
const d = (i - Math.floor(c0 / nLon)) ** 2 + (j - (c0 % nLon)) ** 2;
if (d < bestD) { bestD = d; best = c; }
}
return best;
};
const departC = plusProcheLibre(celluleDe(depart.latitude, depart.longitude));
const arriveeC = plusProcheLibre(celluleDe(arrivee.latitude, arrivee.longitude));
if (departC < 0 || arriveeC < 0) return null;
const dist = new Float64Array(N).fill(Infinity);
const prevC = new Int32Array(N).fill(-1);
const visite = new Uint8Array(N);
dist[departC] = 0;
const DIRS = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
for (let iter = 0; iter < N; iter++) {
let u = -1, ud = Infinity;
for (let c = 0; c < N; c++) {
if (!visite[c] && dist[c] < ud) { ud = dist[c]; u = c; }
}
if (u < 0 || u === arriveeC) break;
visite[u] = 1;
const iu = Math.floor(u / nLon), ju = u % nLon;
const latU = latMin + iu * res, lonU = lonMin + ju * res;
const ventU = champ.ventEn(latU, lonU);
const mU = { tws: ventU.tws, wdir: ventU.wdir, wave: 0, swell: 0 };
for (const [di, dj] of DIRS) {
const iv = iu + di, jv = ju + dj;
if (iv < 0 || iv >= nLat || jv < 0 || jv >= nLon) continue;
const v = iv * nLon + jv;
if (bloque[v]) continue;
const latV = latMin + iv * res, lonV = lonMin + jv * res;
const d = distanceMn(latU, lonU, latV, lonV);
const capM = capDeg(latU, lonU, latV, lonV);
const evalA = evaluerAllure(mU, capM, twaMin, vitesseVoileFn, vitesseFn);
const cout = d / Math.max(0.5, evalA.vmgCap);
if (dist[u] + cout < dist[v]) {
dist[v] = dist[u] + cout;
prevC[v] = u;
}
}
}
if (dist[arriveeC] === Infinity) return null;
const chemin = [];
for (let c = arriveeC; c >= 0; c = prevC[c]) {
const i = Math.floor(c / nLon), j = c % nLon;
chemin.push({ latitude: latMin + i * res, longitude: lonMin + j * res });
}
chemin.reverse();
chemin[0] = { latitude: depart.latitude, longitude: depart.longitude };
chemin[chemin.length - 1] = { latitude: arrivee.latitude, longitude: arrivee.longitude };
return chemin;
}
function simulerRoute(depart, arrivee, objectifs, tDepartMs, prev, nbPoints, pasMn, distanceTotale, vitesseFn, vitesseVoileFn, twaMin, rayonArriveeMn, masque, margeTerreMn) {
const horizon = horizonPrevision(prev);
const limite = Math.min(tDepartMs + HORIZON_SIMULATION_H * 3600000, horizon.finMs);
let pos = { latitude: depart.latitude, longitude: depart.longitude };
let t = tDepartMs;
let eta = null;
const track = [];
let coteVeer = 0;
let engagement = null;
let objIdx = 0;
while (t <= limite) {
let pasCetHour = PAS_SIMULATION_H;
const restant = distanceMn(pos.latitude, pos.longitude, arrivee.latitude, arrivee.longitude);
if (restant <= rayonArriveeMn) {
eta = new Date(t);
const mf = previsionsAuPoint(prev, nbPoints, pasMn, distanceTotale, t, arrivee.latitude, arrivee.longitude);
const capArrivee = capDeg(pos.latitude, pos.longitude, arrivee.latitude, arrivee.longitude);
track.push({
t: t, s: distanceTotale,
lat: arrivee.latitude, lon: arrivee.longitude,
cap: capArrivee, twa: Math.abs(ecartCap(mf.wdir, capArrivee)),
tws: mf.tws, gusts: mf.gusts, wdir: mf.wdir,
wave: mf.wave, waveDir: mf.waveDir, swell: mf.swell, swellDir: mf.swellDir,
vitesse: 0, auMoteur: false, contournement: false
});
break;
}
while (objIdx < objectifs.length - 1 &&
distanceMn(pos.latitude, pos.longitude, objectifs[objIdx].latitude, objectifs[objIdx].longitude) <= 5) objIdx++;
const obj = objectifs[objIdx];
const s = Math.max(0, distanceTotale - restant);
const m = previsionsAuPoint(prev, nbPoints, pasMn, s, t, pos.latitude, pos.longitude);
const capSouhaite = capDeg(pos.latitude, pos.longitude, obj.latitude, obj.longitude);
const evalA = evaluerAllure(m, capSouhaite, twaMin, vitesseVoileFn, vitesseFn);
let cap = evalA.cap;
const twa = evalA.twa;
const vitesse = evalA.vitesse;
let nextPos = avancer(pos.latitude, pos.longitude, cap, vitesse * PAS_SIMULATION_H);
let contournement = false;
const presDuDepart = s <= 20;
const surTerreActuelle = masque ? masque.estSurTerre(pos.latitude, pos.longitude, 0) : false;
if (masque && restant > rayonArriveeMn && !(presDuDepart && surTerreActuelle)) {
const milieu = avancer(pos.latitude, pos.longitude, cap, (vitesse * PAS_SIMULATION_H) / 2);
const bloqueDur = masque.estSurTerre(nextPos.latitude, nextPos.longitude, 0) ||
masque.estSurTerre(milieu.latitude, milieu.longitude, 0);
const bloqueMarge = !bloqueDur &&
(masque.estSurTerre(nextPos.latitude, nextPos.longitude, margeTerreMn) ||
masque.estSurTerre(milieu.latitude, milieu.longitude, margeTerreMn));
if (bloqueMarge) {
contournement = true;
let best = null;
for (let k = 1; k <= 6; k++) {
for (const side of [1, -1]) {
const c = cap + side * k * 15;
const p = avancer(pos.latitude, pos.longitude, c, vitesse * PAS_SIMULATION_H);
if (masque.estSurTerre(p.latitude, p.longitude, 0)) continue;
const d = distanceMn(p.latitude, p.longitude, obj.latitude, obj.longitude);
if (!best || d < best.d) best = { cap: c, pos: p, d: d };
}
}
if (best) { cap = best.cap; nextPos = best.pos; }
} else if (bloqueDur) {
contournement = true;
if (engagement && t < engagement.jusqua) {
const p = avancer(pos.latitude, pos.longitude, engagement.cap, vitesse * PAS_SIMULATION_H);
if (!masque.estSurTerre(p.latitude, p.longitude, 0)) {
cap = engagement.cap;
nextPos = p;
} else {
engagement = null;
}
}
if (!engagement) {
const ordre = coteVeer !== 0 ? [coteVeer, -coteVeer] : [1, -1];
let choix = null, choixSide = 0;
for (const side of ordre) {
const c45 = cap + side * 60;
const p45 = avancer(pos.latitude, pos.longitude, c45, vitesse * PAS_SIMULATION_H);
if (!masque.estSurTerre(p45.latitude, p45.longitude, 0)) {
choix = { cap: c45, pos: p45 };
choixSide = side;
break;
}
}
if (!choix) {
for (const side of ordre) {
let best = null;
for (let k = 1; k <= 6; k++) {
const c = cap + side * k * 15;
const p = avancer(pos.latitude, pos.longitude, c, vitesse * PAS_SIMULATION_H);
if (masque.estSurTerre(p.latitude, p.longitude, 0)) continue;
const d = distanceMn(p.latitude, p.longitude, obj.latitude, obj.longitude);
if (!best || d < best.d) best = { cap: c, pos: p, d: d };
}
if (best) { choix = best; choixSide = side; break; }
}
}
if (choix) {
cap = choix.cap;
nextPos = choix.pos;
coteVeer = choixSide;
engagement = { cap: choix.cap, jusqua: t + 6 * 3600000 };
} else {
let court = null;
for (const side of [1, -1]) {
for (let k = 1; k <= 12; k++) {
const c = cap + side * k * 15;
const p = avancer(pos.latitude, pos.longitude, c, vitesse * 0.25);
if (masque.estSurTerre(p.latitude, p.longitude, 0)) continue;
const d = distanceMn(p.latitude, p.longitude, obj.latitude, obj.longitude);
if (!court || d < court.d) court = { cap: c, pos: p, d: d };
}
}
if (court) {
cap = court.cap;
nextPos = court.pos;
pasCetHour = 0.25;
} else {
nextPos = pos;
}
engagement = null;
coteVeer = 0;
}
}
} else {
engagement = null;
coteVeer = 0;
}
} else {
coteVeer = 0;
}
track.push({
t: t, s: s, lat: pos.latitude, lon: pos.longitude,
cap: norm360(cap), twa: twa, tws: m.tws, gusts: m.gusts, wdir: m.wdir,
wave: m.wave, waveDir: m.waveDir, swell: m.swell, swellDir: m.swellDir,
vitesse: vitesse, auMoteur: evalA.auMoteur, contournement: contournement
});
pos = nextPos;
t += pasCetHour * 3600000;
}
const trackNet = supprimerBoucles(track, 1.5);
const trackOpt = OPTIMISATION_TRACE
? optimiserTrajet(trackNet, prev, nbPoints, pasMn, vitesseFn, twaMin, masque, margeTerreMn)
: trackNet;
const etaNet = eta && trackOpt.length > 0 ? new Date(trackOpt[trackOpt.length - 1].t) : eta;
return {
methode: "dijkstra_simulation",
horizonAtteint: !eta && t > limite,
eta: etaNet,
duree_h: etaNet ? (etaNet.getTime() - tDepartMs) / 3600000 : null,
vitesse_moyenne_nd: etaNet ? distanceTotale / ((etaNet.getTime() - tDepartMs) / 3600000) : null,
track: trackOpt,
bouclesSupprimees: track.length - trackNet.length,
raccourcis: OPTIMISATION_TRACE ? trackNet.length - trackOpt.length : 0
};
}
function segmentRapide(a, b, nbPas, prev, nbPoints, pasMn, vitesseFn, twaMin, masque, margeTerreMn) {
const capAB = capDeg(a.lat, a.lon, b.lat, b.lon);
const dist = distanceMn(a.lat, a.lon, b.lat, b.lon);
for (let d = 0; d <= dist; d += 2) {
const p = avancer(a.lat, a.lon, capAB, d);
if (masque.estSurTerre(p.latitude, p.longitude, margeTerreMn)) return false;
}
const m = previsionsAuPoint(prev, nbPoints, pasMn, (a.s + b.s) / 2, (a.t + b.t) / 2, (a.lat + b.lat) / 2, (a.lon + b.lon) / 2);
const twa = Math.abs(ecartCap(m.wdir, capAB));
if (twa < twaMin) return false;
const v = vitesseFn(m, twa);
if (!(v > 0)) return false;
const dureeH = dist / v;
return dureeH <= nbPas * PAS_SIMULATION_H + 1e-9 && dureeH <= 6;
}
function optimiserTrajet(track, prev, nbPoints, pasMn, vitesseFn, twaMin, masque, margeTerreMn) {
if (!masque || track.length < 3) return track;
const out = [track[0]];
let i = 0;
while (i < track.length - 1) {
let j = i + 1;
for (let k = track.length - 1; k > i + 1; k--) {
if (segmentRapide(track[i], track[k], k - i, prev, nbPoints, pasMn, vitesseFn, twaMin, masque, margeTerreMn)) { j = k; break; }
}
const a = track[i], b = track[j];
const capAB = capDeg(a.lat, a.lon, b.lat, b.lon);
const dist = distanceMn(a.lat, a.lon, b.lat, b.lon);
const m = previsionsAuPoint(prev, nbPoints, pasMn, (a.s + b.s) / 2, (a.t + b.t) / 2, (a.lat + b.lat) / 2, (a.lon + b.lon) / 2);
const twa = Math.abs(ecartCap(m.wdir, capAB));
const v = twa < twaMin ? 0 : vitesseFn(m, twa);
const dureeH = v > 0 ? dist / v : (j - i) * PAS_SIMULATION_H;
const dernier = out[out.length - 1];
out.push(Object.assign({}, b, {
t: dernier.t + dureeH * 3600000,
s: dernier.s + dist,
cap: norm360(capAB)
}));
i = j;
}
return out;
}
function supprimerBoucles(track, rayonMn) {
const res = [];
let decalageT = 0, decalageS = 0;
for (const e of track) {
let cut = -1;
const start = Math.max(0, res.length - 60);
for (let k = start; k < res.length; k++) {
if (distanceMn(res[k].lat, res[k].lon, e.lat, e.lon) <= rayonMn) { cut = k; break; }
}
if (cut >= 0) {
decalageT = e.t - res[cut].t;
decalageS = e.s - res[cut].s;
res.length = cut;
}
res.push(Object.assign({}, e, { t: e.t - decalageT, s: e.s - decalageS }));
}
return res;
}
// --- DANGERS MÉTÉO & ALERTE SATELLITE (< 160 CARACTÈRES ASCII) ---
const SEUILS = [
{ code: "vent_fort", label: "Vent fort",         variable: "tws",   seuil: 25, unite: "nd" },
{ code: "rafales",   label: "Rafales violentes", variable: "gusts", seuil: 30, unite: "nd" },
{ code: "vagues",    label: "Mer très forte",    variable: "wave",  seuil: 2,  unite: "m"  },
{ code: "houle",     label: "Forte houle",       variable: "swell", seuil: 2,  unite: "m"  }
];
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
function previsionAuWaypoint(prev, nbPoints, eta) {
if (!eta || !estDansHorizon(prev, eta.getTime())) return null;
const i = nbPoints - 1;
const cible = eta.getTime();
let j = 0;
let ecartMin = Infinity;
for (let k = 0; k < prev.times.length; k++) {
const t = parseTimeUtcMs(prev.times[k]);
const ecart = Math.abs(t - cible);
if (ecart < ecartMin) { ecartMin = ecart; j = k; }
}
return {
time: prev.times[j],
wind_speed_kn: prev.forecast.wind_speed_10m[i][j],
wind_direction: prev.forecast.wind_direction_10m[i][j],
wind_gusts_kn: prev.forecast.wind_gusts_10m[i][j],
wave_height_m: prev.marine.wind_wave_height[i][j],
swell_height_m: prev.marine.swell_wave_height[i][j]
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
      (typeof e.wave === "number" ? '<rtx:vagues_m>' + (Math.round(e.wave * 10) / 10) + '</rtx:vagues_m>' : '') +
      (typeof e.waveDir === "number" ? '<rtx:dir_vagues_deg>' + Math.round(e.waveDir) + '</rtx:dir_vagues_deg>' : '') +
      (typeof e.swell === "number" ? '<rtx:houle_m>' + (Math.round(e.swell * 10) / 10) + '</rtx:houle_m>' : '') +
      (typeof e.swellDir === "number" ? '<rtx:dir_houle_deg>' + Math.round(e.swellDir) + '</rtx:dir_houle_deg>' : '') +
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
function ecrireGpx(titre, segments, horizon = null) {
fs.mkdirSync(path.dirname(gpxFile), { recursive: true });
fs.writeFileSync(gpxFile, fabriquerGpx(titre, segments, horizon));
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
fs.writeFileSync(routageFile, JSON.stringify({
updatedAt: new Date().toISOString(),
active: false
}, null, 2));
ecrireGpx("Aucun routage actif", []);
console.log(`Aucun waypoint d'arrivée actif : routage-${MODELE_METEO}.json marqué inactif.`);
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
penaliteMer(polaire, Math.max(m.wave, m.swell), twa);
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
const masque = construireMasqueTerre();
const margeTerreMn = typeof destination.margeTerre_mn === "number" && destination.margeTerre_mn >= 0
? destination.margeTerre_mn : MARGE_TERRE_DEFAUT_MN;
if (masque) {
console.log(`Masque terre : grille raster ${masque.resDeg}°, marge de sécurité ${margeTerreMn} mn.`);
} else {
console.warn("routage/masque-terre.json absent : routage sans contournement d'obstacles.");
}
// 1) Tentative de routage isochrone dépendant du temps (grille 2D (lat, lon, t))
let sim = routageIsochrone(
depart, arrivee, maintenantMs, prev, ECHANTILLONS_ROUTE, pasMn,
distanceTotale, vitesseFn, vitesseVoileFn, twaMin, rayonArriveeMn, masque, margeTerreMn
);
// 2) Repli : Dijkstra aligné sur evaluerAllure + simulation horaire sur grille 2D
if (!sim) {
function champVentRepli() {
const t0 = parseTimeUtcMs(prev.times[0]);
const pts = [];
for (let i = 0; i < ECHANTILLONS_ROUTE; i++) {
const f = i / (ECHANTILLONS_ROUTE - 1);
const p = pointRoute(depart, arrivee, f);
const m = previsionsAuPoint(prev, ECHANTILLONS_ROUTE, pasMn, i * pasMn, t0, p.latitude, p.longitude);
pts.push({ lat: p.latitude, lon: p.longitude, tws: m.tws, wdir: m.wdir });
}
return {
ventEn: function(lat, lon) {
let best = pts[0], bd = Infinity;
for (const p of pts) {
const d = (p.lat - lat) ** 2 + (p.lon - lon) ** 2;
if (d < bd) { bd = d; best = p; }
}
return { tws: best.tws, wdir: best.wdir };
}
};
}
let objectifs = [{ latitude: arrivee.latitude, longitude: arrivee.longitude }];
if (masque && polaire) {
let champ = null;
try {
champ = await construireChampVent(depart, arrivee, maintenantMs, grille);
} catch (error) {
console.warn("Champ vent 2D indisponible (" + error.message + ") : repli sur la ligne directe.");
champ = champVentRepli();
}
const chemin = cheminGrille(depart, arrivee, masque, margeTerreMn, champ, twaMin, vitesseVoileFn, vitesseFn);
if (chemin && chemin.length > 1) {
objectifs = chemin;
console.log(`Chemin optimal de repli calculé : ${chemin.length} waypoints.`);
}
}
sim = simulerRoute(
depart, arrivee, objectifs, maintenantMs, prev, ECHANTILLONS_ROUTE, pasMn,
distanceTotale, vitesseFn, vitesseVoileFn, twaMin, rayonArriveeMn, masque, margeTerreMn
);
}
const eta = sim.eta;
const duree_h = sim.duree_h;
const vitesse_moyenne_nd = sim.vitesse_moyenne_nd;
const dangersRoute = dangersSurRoute(prev, ECHANTILLONS_ROUTE, pasMn, sim.track, tHorizonMs);
const dernierHorizon = new Date(tHorizonMs);
const premierPas = sim.track.length > 0 ? sim.track[0] : null;
const out = {
updatedAt: new Date(maintenantMs).toISOString(),
active: true,
route_complete: Boolean(eta),
horizon_atteint: sim.horizonAtteint === true,
horizon_prevision: {
debut: new Date(horizon.debutMs).toISOString(),
fin: new Date(horizon.finMs).toISOString()
},
mode: mode,
methode_routage: sim.methode,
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
duree_h: round(duree_h, 1),
vitesse_moyenne_nd: round(vitesse_moyenne_nd, 2),
dangersRoute: dangersRoute,
previsionArrivee: previsionAuWaypoint(prev, ECHANTILLONS_ROUTE, eta)
};
out.alerte_sat = construireAlerteSat(out);
const segments = [];
for (let k = 0; k < sim.track.length; k += ECHANTILLON_TRAJECTOIRE_H) {
const groupe = sim.track.slice(k, k + ECHANTILLON_TRAJECTOIRE_H);
const e = groupe[0];
segments.push(Object.assign({}, e, { contournement: groupe.some(function(g) { return g.contournement; }) }));
}
ecrireGpx(
"Routage vers " + (out.destination.nom || "waypoint") + " — ETA " + (out.eta || "inconnue"),
segments,
{
debutMs: horizon.debutMs,
finMs: horizon.finMs,
routeComplete: Boolean(eta),
horizonAtteint: sim.horizonAtteint === true,
positionPerimee: positionEstPerimee(positionAgeMin),
positionAgeMin: positionAgeMin,
runId: process.env.GITHUB_RUN_ID || null
}
);
fs.writeFileSync(routageFile, JSON.stringify(out, null, 2));
console.log(
`Routage [${mode}/${out.methode_routage}] vers ${out.destination.nom || "waypoint"} : ` +
    `${out.distance_mn} mn, cap barre ${out.cap_recommande_deg}° (ortho ${out.cap_deg}°), ` +
    (eta ? `ETA ${out.eta} (${out.duree_h} h à ${out.vitesse_moyenne_nd} nd)` : "ETA hors horizon") +
    ` | SAT: ${out.alerte_sat}`
  );
process.exit(0);
}
if (require.main === module) {
calculerRoutage().catch(function(error) {
console.error("Erreur lors du calcul de routage :", error.message);
process.exit(1);
});
}

module.exports = {
fabriquerGpx,
polarVitesse,
previsionsAuPoint,
estDonneeFraiche,
timesCouvrentInstant,
horizonPrevision,
estDansHorizon,
positionEstPerimee,
POSITION_MAX_AGE_MIN,
grilleVentValide,
merValide,
lireGrilleVent,
previsionsRoute,
previsionAuWaypoint,
simulerRoute,
dangersSurRoute,
};
