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
// Côtes du monde embarquées (Natural Earth 110m) : masque de terre statique,
// zéro appel API en CI (l'API elevation est trop souvent en 429 sur les runners).
const masqueFile = path.join(__dirname, "../../routage/masque-terre.json");

const FORECAST_DAYS = 7; // maximum de l'API marine Open-Meteo
const RAYON_TERRE_MN = 3440.065;
const VITESSE_CONSTANTE_DEFAUT_ND = 5;
const SEUIL_MOTEUR_ND = 3;   // sous 3 nd à la voile, on met le moteur
const VITESSE_MOTEUR_ND = 5; // le moteur fait 5 nd
const ECHANTILLONS_ROUTE = 25;
const PAS_SIMULATION_H = 1;
const ECHANTILLON_TRAJECTOIRE_H = 1; // un point de trajectoire tous les N pas de simulation (pas = 1 h)
const HORIZON_SIMULATION_H = 20 * 24;
// Masque de terre rasterisé (routage/masque-terre.json, construit hors ligne à
// partir de Natural Earth 10m par outils/build_masque_raster.js) : lecture O(1)
// par cellule, aucun appel API ni géométrie en CI.
const MARGE_TERRE_DEFAUT_MN = 1; // marge de sécurité autour des côtes, en milles nautiques
const OPTIMISATION_TRACE = false; // false = pas de raccourcis en ligne droite, tracé brut (tests)

// --- LECTURE DES FICHIERS DE CONFIGURATION ---
// destination.json : waypoint d'arrivée édité à la main (jamais affiché sur la carte).
// polaire.json : polaire du voilier (vitesse selon vent et TWA) + pénalité d'état de la mer.
// Le courant n'est pas fourni par l'API Open-Meteo : non pris en compte pour l'instant.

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

// --- GÉOMÉTRIE ---

function toRad(d) { return d * Math.PI / 180; }
function toDeg(r) { return r * 180 / Math.PI; }

function distanceMn(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * RAYON_TERRE_MN * Math.asin(Math.sqrt(a));
}

function capDeg(lat1, lon1, lat2, lon2) {
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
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

// Point à la fraction f de la route orthodromique entre deux positions
function pointRoute(depart, arrivee, f) {
  const lat1 = toRad(depart.latitude), lon1 = toRad(depart.longitude);
  const lat2 = toRad(arrivee.latitude), lon2 = toRad(arrivee.longitude);
  const d = 2 * Math.asin(Math.sqrt(
    Math.sin((lat2 - lat1) / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2
  ));
  if (d === 0) return { latitude: depart.latitude, longitude: depart.longitude };
  const A = Math.sin((1 - f) * d) / Math.sin(d);
  const B = Math.sin(f * d) / Math.sin(d);
  const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
  const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
  const z = A * Math.sin(lat1) + B * Math.sin(lat2);
  return { latitude: toDeg(Math.atan2(z, Math.sqrt(x * x + y * y))), longitude: toDeg(Math.atan2(y, x)) };
}

// --- POLAIRE ET ÉTAT DE LA MER ---

function lerp(a, b, f) { return a + (b - a) * f; }

function indiceBorne(v, table) {
  if (v <= table[0]) return 0;
  if (v >= table[table.length - 1]) return table.length - 2;
  for (let i = 0; i < table.length - 1; i++) {
    if (v >= table[i] && v <= table[i + 1]) return i;
  }
  return table.length - 2;
}

// Interpolation bilinéaire dans la polaire (TWS en lignes, TWA en colonnes)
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

// Pénalité de vitesse selon l'état de la mer : plus forte au près (TWA < 90°)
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

// --- MASQUE DE TERRE RASTERISÉ (routage/masque-terre.json, grille RLE) ---

function construireMasqueTerre() {
  const data = lireJson(masqueFile);
  if (!data || !Array.isArray(data.runs) ||
      typeof data.minLat !== "number" || typeof data.resDeg !== "number" ||
      typeof data.nLat !== "number" || typeof data.nLon !== "number") return null;

  // Décoder le RLE en grille 0/1 (une seule fois au chargement)
  const grid = new Uint8Array(data.nLat * data.nLon);
  let pos = 0, val = 0;
  for (const count of data.runs) {
    if (val === 1) grid.fill(1, pos, pos + count);
    pos += count;
    val = 1 - val;
  }

  function cellule(lat, lon) {
    if (lat < data.minLat || lat > data.maxLat || lon < data.minLon || lon > data.maxLon) return 0; // hors région : mer
    const i = Math.min(data.nLat - 1, Math.max(0, Math.floor((lat - data.minLat) / data.resDeg)));
    const j = Math.min(data.nLon - 1, Math.max(0, Math.floor((lon - data.minLon) / data.resDeg)));
    return grid[i * data.nLon + j];
  }

  return {
    resDeg: data.resDeg,
    // margeMn > 0 : le point est "terre" si le disque de rayon margeMn autour
    // touche une cellule terre (8 directions + le centre) → marge de sécurité côtière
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

// --- PRÉVISIONS OPEN-METEO LE LONG DE LA ROUTE (un appel multi-coordonnées) ---

async function getJson(url, tentative) {
  tentative = tentative || 1;
  const response = await fetch(url);
  // Retry avec backoff sur les 429 (rate limit) et 5xx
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

// Grille de vent du modèle courant, écrite par vent.js (vent-<modele>.json) :// u/v en nd, idx = j*nx+i avec j=0 au nord (la1) et i=0 à l'ouest (lo1).
function lireGrilleVent() {
  const g = lireJson(grilleVentFile);
  if (!g || !Array.isArray(g.times) || !Array.isArray(g.u) || !Array.isArray(g.v) ||
      typeof g.nx !== "number" || typeof g.ny !== "number" ||
      typeof g.lo1 !== "number" || typeof g.la1 !== "number" ||
      typeof g.dx !== "number" || typeof g.dy !== "number") return null;
  return {
    times: g.times,
    ventAuPoint: function(lat, lon, h) {
      const x = (lon - g.lo1) / g.dx;
      const y = (g.la1 - lat) / g.dy;
      const i = Math.min(g.nx - 2, Math.max(0, Math.floor(x)));
      const j = Math.min(g.ny - 2, Math.max(0, Math.floor(y)));
      const fx = Math.min(1, Math.max(0, x - i));
      const fy = Math.min(1, Math.max(0, y - j));
      const idx = function(jj, ii) { return jj * g.nx + ii; };
      const u = lerp(lerp(g.u[h][idx(j, i)], g.u[h][idx(j, i + 1)], fx), lerp(g.u[h][idx(j + 1, i)], g.u[h][idx(j + 1, i + 1)], fx), fy);
      const v = lerp(lerp(g.v[h][idx(j, i)], g.v[h][idx(j, i + 1)], fx), lerp(g.v[h][idx(j + 1, i)], g.v[h][idx(j + 1, i + 1)], fx), fy);
      const tws = Math.sqrt(u * u + v * v);
      const wdir = (Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360;
      return { tws: tws, wdir: wdir };
    }
  };
}

// En multi-coordonnées, Open-Meteo renvoie un TABLEAU (un objet par point,
// chacun avec son propre "hourly") ; en mono-point, un objet unique.
// On normalise dans les deux cas en tableaux indexés par point.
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

// Mer le long de la route : mer.json (mer.js) quand il correspond à la route
// courante (mêmes départ/arrivée), sinon null → repli sur l'API marine.
function lireMer(points) {
  const m = lireJson(merFile);
  if (!m || !Array.isArray(m.times) || !Array.isArray(m.points) ||
      !Array.isArray(m.wind_wave_height) || m.points.length !== points.length) return null;
  const p0 = m.points[0], pN = m.points[m.points.length - 1];
  const a = points[0], b = points[points.length - 1];
  const memeRoute = p0 && pN &&
    Math.abs(p0.latitude - a.latitude) < 1e-3 && Math.abs(p0.longitude - a.longitude) < 1e-3 &&
    Math.abs(pN.latitude - b.latitude) < 1e-3 && Math.abs(pN.longitude - b.longitude) < 1e-3;
  if (!memeRoute) return null;
  return {
    time: m.times,
    wind_wave_height: m.wind_wave_height,
    wind_wave_direction: m.wind_wave_direction,
    swell_wave_height: m.swell_wave_height,
    swell_wave_direction: m.swell_wave_direction
  };
}

async function previsionsRoute(points) {
  const lats = points.map(function(p) { return p.latitude.toFixed(4); }).join(",");
  const lons = points.map(function(p) { return p.longitude.toFixed(4); }).join(",");
  // Vent : grille vent-<modele>.json écrite par vent.js dans le même run (mêmes
  // prévisions que les particules). Repli : appel API forecast avec le modèle.
  // Mer : appel API marine inchangé, sans models (comportement d'origine).
  const grille = lireGrilleVent();
  let f;
  if (grille) {
    const ws = [], wd = [], wg = [];
    for (let i = 0; i < points.length; i++) {
      const a = [], b = [], c = [];
      for (let h = 0; h < grille.times.length; h++) {
        const v = grille.ventAuPoint(points[i].latitude, points[i].longitude, h);
        a.push(v.tws); b.push(v.wdir); c.push(v.tws * 1.4);
      }
      ws.push(a); wd.push(b); wg.push(c);
    }
    f = { time: grille.times, wind_speed_10m: ws, wind_direction_10m: wd, wind_gusts_10m: wg };
  } else {
    console.warn(`vent-${MODELE_METEO}.json illisible : repli sur l'API forecast (modèle ${MODELE_METEO}).`);
    const commonVent = `latitude=${lats}&longitude=${lons}&timezone=UTC&forecast_days=${FORECAST_DAYS}&models=${MODELE_METEO}`;
    const forecast = await getJson(
      `https://api.open-meteo.com/v1/forecast?${commonVent}` +
      `&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn`
    );
    f = normaliser(forecast, ["wind_speed_10m", "wind_direction_10m", "wind_gusts_10m"]);
  }
  const mer = lireMer(points);
  let m;
  if (mer) {
    m = mer;
  } else {
    console.warn("mer.json absent ou route différente : repli sur l'API marine (sans models).");
    const commonMer = `latitude=${lats}&longitude=${lons}&timezone=UTC&forecast_days=${FORECAST_DAYS}`;
    const marine = await getJson(
      `https://marine-api.open-meteo.com/v1/marine?${commonMer}` +
      `&hourly=wind_wave_height,wind_wave_direction,swell_wave_height,swell_wave_direction`
    );
    m = normaliser(marine, ["wind_wave_height", "wind_wave_direction", "swell_wave_height", "swell_wave_direction"]);
  }

  return {
    times: f.time,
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

// --- INTERPOLATION SPATIO-TEMPORELLE LE LONG DE LA ROUTE ---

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

function lerpAngle(a, b, f) {
  return (a + ecartCap(b, a) * f + 360) % 360;
}

function previsionsAuPoint(prev, nbPoints, pasMn, s, tMs) {
  const t0 = new Date(prev.times[0] + "Z").getTime();
  const H = prev.times.length;
  const x = Math.min(Math.max(s / pasMn, 0), nbPoints - 1.001);
  const i = Math.floor(x);
  const f = x - i;
  let j = Math.floor((tMs - t0) / 3600000);
  let g = (tMs - t0) / 3600000 - j;
  if (j >= H - 1) { j = H - 2; g = 1; } // au-delà de l'horizon : on fige la dernière heure
  else if (j < 0) { j = 0; g = 0; }
  return {
    tws: valeurPoint(prev.forecast.wind_speed_10m, i, f, j, g),
    wdir: anglePoint(prev.forecast.wind_direction_10m, i, f, j, g),
    gusts: valeurPoint(prev.forecast.wind_gusts_10m, i, f, j, g),
    wave: valeurPoint(prev.marine.wind_wave_height, i, f, j, g),
    waveDir: prev.marine.wind_wave_direction ? anglePoint(prev.marine.wind_wave_direction, i, f, j, g) : null,
    swell: valeurPoint(prev.marine.swell_wave_height, i, f, j, g),
    swellDir: prev.marine.swell_wave_direction ? anglePoint(prev.marine.swell_wave_direction, i, f, j, g) : null
  };
}

// --- SIMULATION DE LA ROUTE (pas d'une heure, cap recalculé à chaque pas) ---
// La trajectoire simulée (track) sert aussi à détecter les dangers météo sur la route.

function coefAjustementPolaire(polaire) {
  const pct = polaire && typeof polaire.ajustementVitesse_pct === "number" ? polaire.ajustementVitesse_pct : 100;
  return (pct > 0 ? pct : 100) / 100;
}

// Vitesse retenue : à la voile selon la polaire, mais sous SEUIL_MOTEUR_ND on met le moteur
function vitesseAvecMoteur(polaire, tws, twa) {
  const v = polarVitesse(polaire, tws, twa) * coefAjustementPolaire(polaire);
  return v < SEUIL_MOTEUR_ND ? VITESSE_MOTEUR_ND : v;
}

// Champ de vent statique (heure de départ) sur une grille couvrant la route :
// sert au calcul du chemin optimal (Dijkstra). Source : la grille vent-<modele>.json
// de vent.js quand elle existe, sinon appel API multi-coordonnées par lot de 400.
async function construireChampVent(depart, arrivee) {
  const grille = lireGrilleVent();
  if (grille) {
    return {
      ventEn: function(lat, lon) { return grille.ventAuPoint(lat, lon, 0); }
    };
  }
  const marge = 2;
  const latMin = Math.min(depart.latitude, arrivee.latitude) - marge;
  const latMax = Math.max(depart.latitude, arrivee.latitude) + marge;
  const lonMin = Math.min(depart.longitude, arrivee.longitude) - marge;
  const lonMax = Math.max(depart.longitude, arrivee.longitude) + marge;
  const res = 0.3; // ~18 mn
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
  for (let b = 0; b < pts.length; b += 400) { // gros lots pour limiter les appels (429 en CI)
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
    latMin: latMin, lonMin: lonMin, res: res, nLat: nLat, nLon: nLon, tws: tws, wdir: wdir,
    ventEn: function(lat, lon) {
      const i = Math.min(nLat - 1, Math.max(0, Math.round((lat - latMin) / res)));
      const j = Math.min(nLon - 1, Math.max(0, Math.round((lon - lonMin) / res)));
      return { tws: tws[i * nLon + j], wdir: wdir[i * nLon + j] };
    }
  };
}

// Chemin optimal sur la grille (Dijkstra 8 directions) : cellules terre (marge incluse)
// interdites, coût d'un déplacement = distance / vitesse polaire au cap du déplacement.
// Le chemin évite les obstacles de façon globale — plus de poche ni d'oscillation.
function cheminGrille(depart, arrivee, masque, margeMn, champ, polaire, twaMin) {
  const marge = 2;
  const latMin = Math.min(depart.latitude, arrivee.latitude) - marge;
  const latMax = Math.max(depart.latitude, arrivee.latitude) + marge;
  const lonMin = Math.min(depart.longitude, arrivee.longitude) - marge;
  const lonMax = Math.max(depart.longitude, arrivee.longitude) + marge;
  const res = 0.15; // ~9 mn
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
  let departC = celluleDe(depart.latitude, depart.longitude);
  let arriveeC = celluleDe(arrivee.latitude, arrivee.longitude);
  // si départ/arrivée en cellule bloquée, prendre la cellule libre la plus proche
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
  departC = plusProcheLibre(departC);
  arriveeC = plusProcheLibre(arriveeC);
  if (departC < 0 || arriveeC < 0) return null;

  const dist = new Float64Array(N).fill(Infinity);
  const prevC = new Int32Array(N).fill(-1);
  dist[departC] = 0;
  const visite = new Uint8Array(N);
  const DIRS = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
  for (let iter = 0; iter < N; iter++) {
    // plus petite distance non visitée
    let u = -1, ud = Infinity;
    for (let c = 0; c < N; c++) {
      if (!visite[c] && dist[c] < ud) { ud = dist[c]; u = c; }
    }
    if (u < 0) break;
    if (u === arriveeC) break;
    visite[u] = 1;
    const iu = Math.floor(u / nLon), ju = u % nLon;
    const latU = latMin + iu * res, lonU = lonMin + ju * res;
    const ventU = champ.ventEn(latU, lonU);
    for (const [di, dj] of DIRS) {
      const iv = iu + di, jv = ju + dj;
      if (iv < 0 || iv >= nLat || jv < 0 || jv >= nLon) continue;
      const v = iv * nLon + jv;
      if (bloque[v]) continue;
      const latV = latMin + iv * res, lonV = lonMin + jv * res;
      const d = distanceMn(latU, lonU, latV, lonV);
      const capM = capDeg(latU, lonU, latV, lonV);
      const twa = Math.abs(ecartCap(ventU.wdir, capM));
      // vent debout : on moteur (5 nd) plutôt qu'un coût infini
      let vitesse = twa < twaMin ? VITESSE_MOTEUR_ND : vitesseAvecMoteur(polaire, ventU.tws, twa);
      if (!(vitesse > 0)) vitesse = VITESSE_MOTEUR_ND;
      const cout = d / vitesse;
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

function simulerRoute(depart, arrivee, objectifs, prev, nbPoints, pasMn, distanceTotale, vitesseFn, vitesseVoileFn, twaMin, rayonArriveeMn, masque, margeTerreMn) {
  const maintenant = Date.now();
  const limite = maintenant + HORIZON_SIMULATION_H * 3600000;
  let pos = { latitude: depart.latitude, longitude: depart.longitude };
  let t = maintenant;
  let eta = null;
  const track = [];
  let coteVeer = 0; // hystérésis : côté du dernier contournement (+1/-1), évite les aller-retour
  let engagement = null; // { cap, jusqua } : cap de contournement engagé, gardé quelques heures
  let objIdx = 0;

  while (t <= limite) {
    let pasCetHour = PAS_SIMULATION_H; // peut être réduit à 0.25 h pour se dégager d'une poche
    const restant = distanceMn(pos.latitude, pos.longitude, arrivee.latitude, arrivee.longitude);
    if (restant <= rayonArriveeMn) {
      eta = new Date(t);
      // Dernier point de la trace = la destination elle-même, pour que le GPX
      // aille bien jusqu'au point d'arrivée (et non s'arrêter au dernier pas).
      const mf = previsionsAuPoint(prev, nbPoints, pasMn, distanceTotale, t);
      const capArrivee = capDeg(pos.latitude, pos.longitude, arrivee.latitude, arrivee.longitude);
      track.push({
        t: t, s: distanceTotale,
        lat: arrivee.latitude, lon: arrivee.longitude,
        cap: capArrivee, twa: Math.abs(ecartCap(mf.wdir, capArrivee)),
        tws: mf.tws, gusts: mf.gusts, wdir: mf.wdir,
        wave: mf.wave, waveDir: mf.waveDir, swell: mf.swell, swellDir: mf.swellDir,
        vitesse: 0, contournement: false
      });
      break;
    }
    // objectif courant : on suit le chemin calculé (évite les obstacles globalement)
    while (objIdx < objectifs.length - 1 &&
           distanceMn(pos.latitude, pos.longitude, objectifs[objIdx].latitude, objectifs[objIdx].longitude) <= 5) objIdx++;
    const obj = objectifs[objIdx];
    const s = distanceTotale - restant;
    const m = previsionsAuPoint(prev, nbPoints, pasMn, s, t);

    let cap = capDeg(pos.latitude, pos.longitude, obj.latitude, obj.longitude);
    let twa = Math.abs(ecartCap(m.wdir, cap));
    // Au moteur le cap ne dépend pas du vent : on vise directement l'objectif
    // (le contournement de terre est géré plus bas). À la voile, si vent debout,
    // on navigue au plus près sur le bord le plus favorable.
    // Le test "au moteur" se fait au meilleur angle tenable (twaMin), pas au cap
    // direct : sinon un fort vent debout (vitesse polaire ~0 au cap direct)
    // ferait croire à un moteur et le bateau foncerait vent debout à 5 nd.
    const auMoteur = vitesseVoileFn(m, Math.max(twa, twaMin)) < SEUIL_MOTEUR_ND;
    if (!auMoteur && twa < twaMin) {
      cap = m.wdir + (ecartCap(cap, m.wdir) > 0 ? twaMin : -twaMin);
      twa = twaMin;
    }

    const vitesse = vitesseFn(m, twa);
    let nextPos = avancer(pos.latitude, pos.longitude, cap, vitesse * PAS_SIMULATION_H);
    let contournement = false;

    // Contournement des terres : jusqu'au rayon d'arrivée, le prochain pas doit
    // rester à l'eau (marge incluse) ; sinon on vire. Plus d'exemption de la zone
    // d'arrivée. Seule exception : position courante sur terre près du départ (port).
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
        // Marge seule : on glisse le long de la côte vers la destination (greedy),
        // sans s'engager : la marge est une préférence, pas un obstacle.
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
        // Engagement de contournement : tant qu'un engagement est actif et viable,
        // on le garde (évite de re-aimaner la destination à chaque pas, ce qui
        // provoquait des aller-retour au large des caps). Les candidats sont
        // filtrés sur la cellule TERRE DURE (marge 0) : la marge de sécurité ne
        // s'applique qu'au contrôle de la route directe, jamais comme blocage.
        if (engagement && t < engagement.jusqua) {
          const p = avancer(pos.latitude, pos.longitude, engagement.cap, vitesse * PAS_SIMULATION_H);
          if (!masque.estSurTerre(p.latitude, p.longitude, 0)) {
            cap = engagement.cap;
            nextPos = p;
          } else {
            engagement = null; // l'engagement mène sur terre : on recalcule
          }
        }
        if (!engagement) {
          // On essaie d'abord du même côté que le dernier contournement (hystérésis)
          const ordre = coteVeer !== 0 ? [coteVeer, -coteVeer] : [1, -1];
          let choix = null, choixSide = 0;
          for (const side of ordre) {
            // d'abord un engagement franc à ±45° s'il y a de l'eau
            const c45 = cap + side * 60;
            const p45 = avancer(pos.latitude, pos.longitude, c45, vitesse * PAS_SIMULATION_H);
            if (!masque.estSurTerre(p45.latitude, p45.longitude, 0)) {
              choix = { cap: c45, pos: p45 };
              choixSide = side;
              break;
            }
          }
          if (!choix) {
            // repli : meilleur candidat à l'eau entre ±15° et ±90°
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
            // Aucun candidat à l'eau sur un pas d'une heure (poche étroite, ex. cap) :
            // on retente avec des petits pas de 15 min pour se dégager.
            let court = null;
            for (const side of [1, -1]) {
              for (let k = 1; k <= 12; k++) { // jusqu'à ±180° : permet de faire demi-tour pour sortir d'une poche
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
              nextPos = pos; // vraiment bloqué : on n'avance pas ce pas
            }
            engagement = null;
            coteVeer = 0;
          }
        }
      } else {
        engagement = null; // route directe de nouveau libre
        coteVeer = 0;
      }
    } else {
      coteVeer = 0;
    }

    track.push({ t: t, s: s, lat: pos.latitude, lon: pos.longitude, cap: cap, twa: twa, tws: m.tws, gusts: m.gusts, wdir: m.wdir, wave: m.wave, waveDir: m.waveDir, swell: m.swell, swellDir: m.swellDir, vitesse: vitesse, contournement: contournement });
    pos = nextPos;
    // Chaque point de trace est estampillé à son VRAI temps simulé (cumul des pas
    // depuis l'heure courante) : pas d'arrondi à l'heure pleine, sinon le 2e point
    // serait daté de l'heure pleine suivante alors que le bateau a déjà parcouru un
    // pas entier (ex. routage calculé à 13:59 : 2e point daté 14:00 mais ~6 mn déjà faits).
    t += pasCetHour * 3600000;
  }

  // Post-traitement : suppression des boucles (aller-retour) résiduelles.
  // Si le tracé repasse à moins de rayonMn d'un point déjà visité (dans les 60
  // derniers pas), on coupe la boucle et on recale les temps/distances.
  const trackNet = supprimerBoucles(track, 1.5);
  const trackOpt = OPTIMISATION_TRACE
    ? optimiserTrajet(trackNet, prev, nbPoints, pasMn, vitesseFn, twaMin, masque, margeTerreMn)
    : trackNet;
  const etaNet = eta && trackOpt.length > 0 ? new Date(trackOpt[trackOpt.length - 1].t) : eta;

  return {
    eta: etaNet,
    duree_h: etaNet ? (etaNet.getTime() - maintenant) / 3600000 : null,
    vitesse_moyenne_nd: etaNet ? distanceTotale / ((etaNet.getTime() - maintenant) / 3600000) : null,
    track: trackOpt,
    bouclesSupprimees: track.length - trackNet.length,
    raccourcis: OPTIMISATION_TRACE ? trackNet.length - trackOpt.length : 0
  };
}

// --- OPTIMISATION DU TRACÉ : raccourcis en ligne droite ---
// Pour chaque point, on cherche le point le plus lointain joignable directement :
// le segment ne doit pas toucher la terre (marge incluse, échantillonné tous les
// 2 mn) et ne doit pas être plus lent que le détour actuel (temps estimé via la
// polaire au cap du segment ; un segment vent debout est rejeté car non navigable).
function segmentRapide(a, b, nbPas, prev, nbPoints, pasMn, vitesseFn, twaMin, masque, margeTerreMn) {
  const capAB = capDeg(a.lat, a.lon, b.lat, b.lon);
  const dist = distanceMn(a.lat, a.lon, b.lat, b.lon);
  for (let d = 0; d <= dist; d += 2) {
    const p = avancer(a.lat, a.lon, capAB, d);
    if (masque.estSurTerre(p.latitude, p.longitude, margeTerreMn)) return false;
  }
  const m = previsionsAuPoint(prev, nbPoints, pasMn, (a.s + b.s) / 2, (a.t + b.t) / 2);
  const twa = Math.abs(ecartCap(m.wdir, capAB));
  if (twa < twaMin) return false; // vent debout : le bateau ne peut pas tenir ce cap
  const v = vitesseFn(m, twa);
  if (!(v > 0)) return false;
  const dureeH = dist / v;
  return dureeH <= nbPas * PAS_SIMULATION_H + 1e-9 && dureeH <= 6; // raccourci plafonné à 6 h pour garder le tracé lisible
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
    const m = previsionsAuPoint(prev, nbPoints, pasMn, (a.s + b.s) / 2, (a.t + b.t) / 2);
    const twa = Math.abs(ecartCap(m.wdir, capAB));
    const v = twa < twaMin ? 0 : vitesseFn(m, twa);
    const dureeH = v > 0 ? dist / v : (j - i) * PAS_SIMULATION_H;
    const dernier = out[out.length - 1];
    out.push(Object.assign({}, b, {
      t: dernier.t + dureeH * 3600000,
      s: dernier.s + dist,
      cap: ((capAB % 360) + 360) % 360
      // on garde twa/tws/vitesse du point simulé (b) : le bateau avance en
      // empannant même si le segment direct est vent debout — pas de vitesse 0 fictive
    }));
    i = j;
  }
  return out;
}

// Supprime les boucles d'un tracé : si un point est à moins de rayonMn d'un point
// déjà visité, tout ce qui est entre les deux est un aller-retour inutile.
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
      // res[cut] a déjà son temps/distance recalés : le nouveau décalage cumulé
      // vaut directement e.t - res[cut].t (et idem pour s)
      decalageT = e.t - res[cut].t;
      decalageS = e.s - res[cut].s;
      res.length = cut; // on enlève la boucle
    }
    res.push(Object.assign({}, e, { t: e.t - decalageT, s: e.s - decalageS }));
  }
  return res;
}

// --- DANGERS MÉTÉO SUR LA ROUTE ---
// Mêmes seuils que alertes.js (à la position du bateau) ; ici évalués le long de
// la trajectoire simulée, uniquement dans la fenêtre de prévision disponible.

const SEUILS = [
  { code: "vent_fort", label: "Vent fort",         variable: "tws",   seuil: 25, unite: "nd" },
  { code: "rafales",   label: "Rafales violentes", variable: "gusts", seuil: 30, unite: "nd" },
  { code: "vagues",    label: "Mer très forte",    variable: "wave",  seuil: 2,  unite: "m"  },
  { code: "houle",     label: "Forte houle",       variable: "swell", seuil: 2,  unite: "m"  }
];

function dangersSurRoute(prev, nbPoints, pasMn, track, tHorizonMs) {
  const episodes = {};
  for (const etape of track) {
    if (etape.t > tHorizonMs) continue;
    const m = previsionsAuPoint(prev, nbPoints, pasMn, etape.s, etape.t);
    const heure = new Date(etape.t).toISOString().slice(0, 16);
    for (const s of SEUILS) {
      const v = m[s.variable];
      if (typeof v !== "number" || v < s.seuil) continue;
      const e = episodes[s.code];
      if (!e) {
        episodes[s.code] = { code: s.code, label: s.label, unite: s.unite, max: v, heureMax: heure,
          latitude: etape.lat, longitude: etape.lon, distance_mn: etape.s };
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

// Prévision horaire au waypoint (dernier point de la route) à l'heure la plus proche de l'ETA
function previsionAuWaypoint(prev, nbPoints, eta) {
  const i = nbPoints - 1;
  const cible = eta ? eta.getTime() : Date.now();
  let j = 0;
  let ecartMin = Infinity;
  for (let k = 0; k < prev.times.length; k++) {
    const t = new Date(prev.times[k] + "Z").getTime();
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

function fabriquerGpx(titre, segments) {
  const pts = segments.map(function(e) {
    const cap = ((e.cap % 360) + 360) % 360;
    return '    <trkpt lat="' + e.lat.toFixed(4) + '" lon="' + e.lon.toFixed(4) + '">' +
      '<time>' + new Date(e.t).toISOString() + '</time>' +
      '<extensions>' +
      '<rtx:cap>' + Math.round(cap) + '</rtx:cap>' +
      '<rtx:twa>' + Math.round(e.twa) + '</rtx:twa>' +
      '<rtx:vent_nd>' + (Math.round(e.tws * 10) / 10) + '</rtx:vent_nd>' +
      (typeof e.wdir === "number" ? '<rtx:vent_dir_deg>' + Math.round(e.wdir) + '</rtx:vent_dir_deg>' : '') +
      (typeof e.gusts === "number" ? '<rtx:rafales_nd>' + (Math.round(e.gusts * 10) / 10) + '</rtx:rafales_nd>' : '') +
      '<rtx:vitesse_nd>' + (Math.round(e.vitesse * 100) / 100) + '</rtx:vitesse_nd>' +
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
    '<metadata><name>' + xmlEscape(titre) + '</name><time>' + new Date().toISOString() + '</time></metadata>\n' +
    '<trk><name>' + xmlEscape(titre) + '</name><trkseg>\n' + (pts || '    <!-- aucun segment -->') + '\n  </trkseg></trk>\n</gpx>\n';
}

function ecrireGpx(titre, segments) {
  fs.mkdirSync(path.dirname(gpxFile), { recursive: true });
  fs.writeFileSync(gpxFile, fabriquerGpx(titre, segments));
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

  let prev;
  try {
    prev = await previsionsRoute(route);
  } catch (error) {
    console.error("Impossible de récupérer les prévisions sur la route :", error.message);
    process.exit(1);
  }

  const polaire = lirePolaire();
  const tHorizonMs = new Date(prev.times[prev.times.length - 1] + "Z").getTime();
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
    // Repli : vitesse constante (destination.vitesseEstimee_nd)
    mode = "vitesse_constante";
    const v = typeof destination.vitesseEstimee_nd === "number" && destination.vitesseEstimee_nd > 0
      ? destination.vitesseEstimee_nd : VITESSE_CONSTANTE_DEFAUT_ND;
    vitesseFn = function() { return v; };
    vitesseVoileFn = function() { return v; };
    console.warn("polaire.json absente ou invalide : ETA à vitesse constante (" + v + " nd).");
  }

  // Masque de terre statique embarqué ; s'il manque, le routage continue sans contournement
  const masque = construireMasqueTerre();
  const margeTerreMn = typeof destination.margeTerre_mn === "number" && destination.margeTerre_mn >= 0
    ? destination.margeTerre_mn : MARGE_TERRE_DEFAUT_MN;
  if (masque) {
    console.log(`Masque terre : grille raster ${masque.resDeg}° (Natural Earth 10m), marge de sécurité ${margeTerreMn} mn.`);
  } else {
    console.warn("routage/masque-terre.json absent : routage sans contournement d'obstacles.");
  }

  // Champ de vent de repli : échantillonné sur la ligne directe (prévisions déjà
  // récupérées), heure de départ — utilisé si le champ 2D échoue (429 en CI) pour
  // que le Dijkstra (et donc l'évitement de terre) tourne quand même.
  function champVentRepli() {
    const t0 = new Date(prev.times[0] + "Z").getTime();
    const pts = [];
    for (let i = 0; i < ECHANTILLONS_ROUTE; i++) {
      const f = i / (ECHANTILLONS_ROUTE - 1);
      const p = pointRoute(depart, arrivee, f);
      const m = previsionsAuPoint(prev, ECHANTILLONS_ROUTE, pasMn, i * pasMn, t0);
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

  // Chemin optimal sur la grille (Dijkstra) quand le masque est dispo : la simulation
  // suit ensuite ces objectifs, ce qui évite les poches et oscillations au niveau des caps
  let objectifs = [{ latitude: arrivee.latitude, longitude: arrivee.longitude }];
  if (masque && polaire) {
    let champ = null;
    try {
      champ = await construireChampVent(depart, arrivee);
    } catch (error) {
      console.warn("Champ vent 2D indisponible (" + error.message + ") : repli sur le vent de la ligne directe.");
      champ = champVentRepli();
    }
    const chemin = cheminGrille(depart, arrivee, masque, margeTerreMn, champ, polaire, twaMin);
    if (chemin && chemin.length > 1) {
      objectifs = chemin;
      console.log(`Chemin optimal calculé : ${chemin.length} waypoints.`);
    } else {
      console.warn("Chemin grille introuvable : repli sur la route directe.");
    }
  }

  const sim = simulerRoute(depart, arrivee, objectifs, prev, ECHANTILLONS_ROUTE, pasMn, distanceTotale, vitesseFn, vitesseVoileFn, twaMin, rayonArriveeMn, masque, margeTerreMn);
  const eta = sim.eta;
  const duree_h = sim.duree_h;
  const vitesse_moyenne_nd = sim.vitesse_moyenne_nd;
  const dangersRoute = dangersSurRoute(prev, ECHANTILLONS_ROUTE, pasMn, sim.track, tHorizonMs);

  const dernierHorizon = new Date(tHorizonMs);

  const out = {
    updatedAt: new Date().toISOString(),
    active: true,
    mode: mode,
    destination: {
      nom: typeof destination.nom === "string" ? destination.nom : null,
      latitude: arrivee.latitude,
      longitude: arrivee.longitude,
      rayonArrivee_mn: rayonArriveeMn
    },
    depuis: { latitude: depart.latitude, longitude: depart.longitude },
    distance_mn: round(distanceTotale, 1),
    cap_deg: round(capInitial, 0),
    eta: eta ? eta.toISOString() : null,
    eta_dans_prevision: eta ? eta <= dernierHorizon : false,
    duree_h: round(duree_h, 1),
    vitesse_moyenne_nd: round(vitesse_moyenne_nd, 2),
    dangersRoute: dangersRoute,
    previsionArrivee: previsionAuWaypoint(prev, ECHANTILLONS_ROUTE, eta)
  };

  // Trajectoire simulée en GPX (un point tous les ECHANTILLON_TRAJECTOIRE_H pas ;
  // le drapeau contournement est vrai si l'un des pas du groupe a contourné)
  const segments = [];
  for (let k = 0; k < sim.track.length; k += ECHANTILLON_TRAJECTOIRE_H) {
    const groupe = sim.track.slice(k, k + ECHANTILLON_TRAJECTOIRE_H);
    const e = groupe[0];
    segments.push(Object.assign({}, e, { contournement: groupe.some(function(g) { return g.contournement; }) }));
  }
  ecrireGpx(
    "Routage vers " + (out.destination.nom || "waypoint") + " — ETA " + (out.eta || "inconnue"),
    segments
  );

  fs.writeFileSync(routageFile, JSON.stringify(out, null, 2));
  console.log(
    `Routage [${mode}] (vent : modèle ${MODELE_METEO}, mer : appel marine inchangé, sans models) vers ${out.destination.nom || "waypoint"} : ` +
    `${out.distance_mn} mn, cap ${out.cap_deg}°, ` +
    (eta ? `ETA ${out.eta} (${out.duree_h} h à ${out.vitesse_moyenne_nd} nd en moyenne)` : "ETA hors horizon de simulation") +
    (dangersRoute.length > 0 ? ` — ${dangersRoute.length} danger(s) détecté(s) sur la route` : "") +
    (sim.track.some(function(e) { return e.contournement; }) ? " — contournement de terre effectué" : "") +
    (sim.bouclesSupprimees > 0 ? ` — ${sim.bouclesSupprimees} boucle(s) supprimée(s)` : "") +
    (sim.raccourcis > 0 ? ` — ${sim.raccourcis} segment(s) raccourci(s)` : "")
  );
  process.exit(0);
}

calculerRoutage().catch(function(error) {
  console.error("Erreur lors du calcul de routage :", error.message);
  process.exit(1);
});
