const fs = require("fs");
const path = require("path");
const { construireMasqueTerre, grilleMerValide, fichierMerPourSource } = require("./routage.js");

const REPO = path.join(__dirname, "../../");
const positionFile = path.join(REPO, "position.json");
const destinationFile = path.join(REPO, "destination.json");
const merFile = fichierMerPourSource();

const FORECAST_DAYS = 7;
const PAS_HAUTE_RES = 0.25;
const PAS_REPLI = 0.5;
const MARGE_DEG = 2;
const VARIABLES_PARTITIONS = [
  "wind_wave_height",
  "wind_wave_direction",
  "swell_wave_height",
  "swell_wave_direction",
];
const PERIODES_PARTITIONS = ["wind_wave_period", "swell_wave_period"];
const VARIABLES_TOTALES = ["wave_height", "wave_direction"];
const PERIODES_TOTALES = ["wave_period"];

function modeMer() {
  return process.env.MODE_MER === "total" ? "total" : "partitions";
}

function configurationMer(mode = modeMer()) {
  const total = mode === "total";
  const variables = total ? VARIABLES_TOTALES : VARIABLES_PARTITIONS;
  const periodes = total ? PERIODES_TOTALES : PERIODES_PARTITIONS;
  return { mode, variables, periodes, api: [...variables, ...periodes] };
}

function modeleMarin() {
  return process.env.MODELE_MARIN || "";
}

function lireJson(f) {
  try { return JSON.parse(fs.readFileSync(f, "utf-8")); } catch (e) { return null; }
}

function bboxDepuisPoints(depart, arrivee) {
  return {
    minLat: Math.min(depart.latitude, arrivee.latitude),
    maxLat: Math.max(depart.latitude, arrivee.latitude),
    minLon: Math.min(depart.longitude, arrivee.longitude),
    maxLon: Math.max(depart.longitude, arrivee.longitude),
  };
}

function lireZoneRoutage() {
  const position = lireJson(positionFile);
  const destination = lireJson(destinationFile);
  if (!position || typeof position.latitude !== "number" || typeof position.longitude !== "number") {
    throw new Error("position.json invalide");
  }
  const depart = { latitude: position.latitude, longitude: position.longitude };
  const arrivee = destination && destination.active === true &&
    typeof destination.latitude === "number" && typeof destination.longitude === "number"
    ? { latitude: destination.latitude, longitude: destination.longitude }
    : depart;
  return { depart, arrivee, bbox: bboxDepuisPoints(depart, arrivee) };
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
    if (d < bd) { best = i; bd = d; }
  }
  return best;
}

function comblerNullsTerre(series, autorises, nx, ny, variables = VARIABLES_PARTITIONS, completRequis = true, diagnostics = null) {
  const nbCellules = nx * ny;
  const cellules = new Set();
  for (const v of variables) {
    for (let h = 0; h < series[v].length; h++) {
      const valeurs = series[v][h];
      const autorise = autorises[v][h];
      const sources = new Array(nbCellules).fill(-1);
      const file = [];
      for (let idx = 0; idx < nbCellules; idx++) {
        if (typeof valeurs[idx] === "number" && Number.isFinite(valeurs[idx])) {
          sources[idx] = idx;
          file.push(idx);
        }
      }
      if (file.length === 0) {
        if (completRequis) {
          if (diagnostics) {
            diagnostics.variable = v;
            diagnostics.indexHoraire = h;
          }
          return null;
        }
        continue;
      }

      for (let cursor = 0; cursor < file.length; cursor++) {
        const idx = file[cursor];
        const j = Math.floor(idx / nx);
        const i = idx - j * nx;
        const voisins = [];
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            if (di === 0 && dj === 0) continue;
            const ii = i + di, jj = j + dj;
            if (ii >= 0 && ii < nx && jj >= 0 && jj < ny) voisins.push(jj * nx + ii);
          }
        }
        for (const nidx of voisins) {
          if (sources[nidx] !== -1 || !autorise[nidx]) continue;
          sources[nidx] = sources[idx];
          valeurs[nidx] = valeurs[sources[idx]];
          cellules.add(nidx);
          file.push(nidx);
        }
      }
    }
  }
  return cellules.size;
}

function construireGrilleMer(reponses, lats, lons, pas, masque = null, mode = modeMer(), diagnostics = null) {
  const configuration = configurationMer(mode);
  const reponsesIgnorees = [];
  function echec(raison, details = {}) {
    if (diagnostics) {
      diagnostics.raison = raison;
      Object.assign(diagnostics, details);
      if (reponsesIgnorees.length > 0) diagnostics.reponsesIgnorees = reponsesIgnorees.slice(0, 5);
    }
    return null;
  }
  const reference = reponses.find((r) => r && r.hourly && Array.isArray(r.hourly.time) &&
    configuration.variables.every((v) => Array.isArray(r.hourly[v])));
  if (!reference || reference.hourly.time.length < 2) {
    return echec("référence horaire absente ou invalide", { nombreReponses: reponses.length });
  }

  const times = reference.hourly.time;
  const nx = lons.length, ny = lats.length;
  const variablesPresentes = configuration.api.filter((v) => configuration.variables.includes(v) || reponses.some((r) =>
    r && r.hourly && Array.isArray(r.hourly[v])
  ));
  const series = Object.fromEntries(variablesPresentes.map((v) => [
    v,
    Array.from({ length: times.length }, () => new Array(nx * ny).fill(NaN)),
  ]));
  const autorises = Object.fromEntries(variablesPresentes.map((v) => [
    v,
    Array.from({ length: times.length }, () => new Array(nx * ny).fill(false)),
  ]));
  const nullsObserves = configuration.mode === "total"
    ? Object.fromEntries(configuration.variables.map((v) => [
        v,
        Array.from({ length: times.length }, () => new Array(nx * ny).fill(false)),
      ]))
    : null;

  for (let index = 0; index < reponses.length; index++) {
    const r = reponses[index];
    const motif = !r || !r.hourly || !Array.isArray(r.hourly.time)
      ? "horaires absents"
      : r.hourly.time.length !== times.length
        ? "nombre d’horaires différent"
        : r.hourly.time.some((t, i) => t !== times[i])
          ? "horaires différents"
          : typeof r.latitude !== "number" || typeof r.longitude !== "number"
            ? "coordonnées absentes"
            : null;
    if (motif) {
      reponsesIgnorees.push({
        index,
        latitude: r && typeof r.latitude === "number" ? r.latitude : null,
        longitude: r && typeof r.longitude === "number" ? r.longitude : null,
        motif,
      });
      continue;
    }
    const latitudeDemandee = Number.isFinite(r.requestedLatitude) ? r.requestedLatitude : r.latitude;
    const longitudeDemandee = Number.isFinite(r.requestedLongitude) ? r.requestedLongitude : r.longitude;
    const j = ny - 1 - indexLePlusProche(lats, latitudeDemandee);
    const i = indexLePlusProche(lons, longitudeDemandee);
    const idx = j * nx + i;
    const surTerre = masque && typeof masque.estSurTerre === "function" &&
      masque.estSurTerre(latitudeDemandee, longitudeDemandee, 0);
    for (const v of variablesPresentes) {
      if (!Array.isArray(r.hourly[v])) continue;
      for (let h = 0; h < times.length; h++) {
        const valeur = r.hourly[v][h];
        if (typeof valeur === "number" && Number.isFinite(valeur)) {
          series[v][h][idx] = valeur;
          if (nullsObserves && nullsObserves[v]) nullsObserves[v][h][idx] = false;
        } else if (valeur === null) {
          if (nullsObserves && nullsObserves[v]) nullsObserves[v][h][idx] = true;
          if (surTerre) autorises[v][h][idx] = true;
        }
      }
    }
  }

  const cellulesCotieres = [];
  if (nullsObserves && masque && typeof masque.estSurTerre === "function") {
    function terreConnue(idx) {
      const j = Math.floor(idx / nx);
      const latitude = lats[ny - 1 - j];
      const longitude = lons[idx - j * nx];
      return masque.estSurTerre(latitude, longitude, 0);
    }
    for (let idx = 0; idx < nx * ny; idx++) {
      const persistant = configuration.variables.every((v) =>
        nullsObserves[v].every((ligne) => ligne[idx] === true)
      );
      if (!persistant || terreConnue(idx)) continue;
      const j = Math.floor(idx / nx);
      const i = idx - j * nx;
      const voisins = [];
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          if (di === 0 && dj === 0) continue;
          const ii = i + di, jj = j + dj;
          if (ii >= 0 && ii < nx && jj >= 0 && jj < ny) voisins.push(jj * nx + ii);
        }
      }
      if (!voisins.some(terreConnue)) continue;
      cellulesCotieres.push(idx);
      for (const v of configuration.variables) {
        for (let h = 0; h < times.length; h++) autorises[v][h][idx] = true;
      }
    }
  }

  const seriesDeBase = Object.fromEntries(configuration.variables.map((v) => [v, series[v]]));
  const autorisesDeBase = Object.fromEntries(configuration.variables.map((v) => [v, autorises[v]]));
  const cellulesTerreExtrapolées = comblerNullsTerre(
    seriesDeBase, autorisesDeBase, nx, ny, configuration.variables, true, diagnostics
  );
  if (cellulesTerreExtrapolées === null) return echec("comblement terrestre impossible");
  for (const v of configuration.variables) {
    for (let h = 0; h < times.length; h++) {
      for (let idx = 0; idx < nx * ny; idx++) {
        const valeur = series[v][h][idx];
        if (typeof valeur === "number" && Number.isFinite(valeur)) continue;
        const j = Math.floor(idx / nx);
        return echec("valeur core non finie", {
          variable: v,
          indexHoraire: h,
          heure: times[h],
          indexCellule: idx,
          latitude: lats[ny - 1 - j],
          longitude: lons[idx - j * nx],
        });
      }
    }
  }
  for (const v of configuration.periodes) {
    if (!series[v]) continue;
    comblerNullsTerre({ [v]: series[v] }, { [v]: autorises[v] }, nx, ny, [v], false);
    if (!series[v].some((ligne) => ligne.some((valeur) => typeof valeur === "number" && Number.isFinite(valeur)))) {
      delete series[v];
    }
  }

  return {
    ...(configuration.mode === "total" ? { mode_mer: "total" } : {}),
    nx,
    ny,
    lo1: lons[0],
    la1: lats[ny - 1],
    lo2: lons[nx - 1],
    la2: lats[0],
    dx: pas,
    dy: pas,
    times,
    land_cells_extrapolated: cellulesTerreExtrapolées,
    ...(cellulesCotieres.length > 0 ? {
      coastal_cells_extrapolated: cellulesCotieres.length,
      coastal_cells: cellulesCotieres,
    } : {}),
    ...series,
  };
}

function calculerDelaiRetryMarin(retryAfter, tentative) {
  const secondes = Number(retryAfter);
  if (retryAfter !== null && retryAfter !== "" && Number.isFinite(secondes)) {
    return Math.max(1000, secondes * 1000);
  }
  return tentative * 10000;
}

async function getJson(url, tentative = 1) {
  let response;
  try {
    response = await fetch(url);
  } catch (error) {
    if (tentative < 6) {
      const attente = tentative * 10000;
      console.warn(`Erreur réseau marine, nouvelle tentative dans ${attente / 1000} s...`);
      await new Promise((r) => setTimeout(r, attente));
      return getJson(url, tentative + 1);
    }
    throw error;
  }
  if ((response.status === 429 || response.status >= 500) && tentative < 6) {
    const retryAfter = response.headers && typeof response.headers.get === "function"
      ? response.headers.get("retry-after")
      : null;
    const attente = calculerDelaiRetryMarin(retryAfter, tentative);
    console.warn(`API ${response.status}, nouvelle tentative dans ${attente / 1000} s...`);
    await new Promise((r) => setTimeout(r, attente));
    return getJson(url, tentative + 1);
  }
  if (!response.ok) {
    throw new Error(`Erreur API (${response.status}) : ${url.slice(0, 120)}...`);
  }
  const data = await response.json();
  if (data && data.error) throw new Error("API marine : " + (data.reason || "erreur inconnue"));
  return data;
}

async function getGrilleMultiPoints(lats, lons) {
  const reponses = [];
  const configuration = configurationMer();
  for (const lat of lats) {
    const modele = modeleMarin();
    const url = "https://marine-api.open-meteo.com/v1/marine?latitude=" + lons.map(() => lat).join(",") +
      "&longitude=" + lons.join(",") +
      `&timezone=UTC&forecast_days=${FORECAST_DAYS}` +
      `&hourly=${configuration.api.join(",")}` +
      (modele ? `&models=${encodeURIComponent(modele)}` : "");
    const partie = await getJson(url);
    const recu = Array.isArray(partie) ? partie : [partie];
    if (recu.length !== lons.length) {
      throw new Error(`Réponse marine : ${recu.length} points reçus pour ${lons.length} demandés.`);
    }
    recu.forEach((r, index) => {
      if (!r || typeof r !== "object") return;
      r.requestedLatitude = lat;
      r.requestedLongitude = lons[index];
    });
    reponses.push(...recu);
    await new Promise((r) => setTimeout(r, 500));
  }
  return reponses;
}

function cacheMerValide(data, brut, maintenantMs = Date.now(), mode = modeMer()) {
  if (!data || (data.mode_mer || "partitions") !== mode || !grilleMerValide(data, maintenantMs)) return false;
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

function doitReplierResolution(error) {
  const message = error && typeof error.message === "string" ? error.message : "";
  return /\b429\b/.test(message) || message.includes("Réponse marine incomplète ou incohérente");
}

async function main() {
  const zone = lireZoneRoutage();
  const cache = lireJson(merFile);
  if (cacheMerValide(cache, zone.bbox)) {
    console.log(`Grille marine en cache fraîche (${cache.runId || "run inconnu"}, maj ${cache.updatedAt}) : appel Open-Meteo évité.`);
    return;
  }
  const masque = construireMasqueTerre();
  if (!masque) console.warn("Masque terre absent : les valeurs marines nulles ne seront pas extrapolées.");
  let grille = null, bbox = null;
  for (const pas of [PAS_HAUTE_RES, PAS_REPLI]) {
    bbox = arrondirBbox(zone.bbox, pas);
    const { lats, lons } = grilleDepuisBbox(bbox, pas);
    console.log(`Récupération grille marine ${lats.length}x${lons.length} à ${pas}° sur la zone A* + ${MARGE_DEG}° : ${lats.length * lons.length} points.`);
    try {
      const reponses = await getGrilleMultiPoints(lats, lons);
      const diagnostics = {};
      grille = construireGrilleMer(reponses, lats, lons, pas, masque, modeMer(), diagnostics);
      if (!grille) {
        const detail = Object.keys(diagnostics).length > 0 ? ` — ${JSON.stringify(diagnostics)}` : "";
        throw new Error(`Réponse marine incomplète ou incohérente${detail}`);
      }
      break;
    } catch (e) {
      if (pas === PAS_HAUTE_RES && doitReplierResolution(e)) {
        console.warn(`Échec marine à ${pas}° : repli sur ${PAS_REPLI}°.`);
        continue;
      }
      throw e;
    }
  }
  if (!grille) throw new Error(`Grille marine indisponible à ${PAS_HAUTE_RES}° et ${PAS_REPLI}°`);

  const modele = modeleMarin();
  const payload = {
    updatedAt: new Date().toISOString(),
    runId: process.env.GITHUB_RUN_ID || null,
    source: modele ? `Open-Meteo marine ${modele}` : "Open-Meteo marine (modèle par défaut)",
    ...(modele ? { modeleMarin: modele } : {}),
    ...(process.env.MODELE_METEO ? { modeleMeteo: process.env.MODELE_METEO } : {}),
    depuis: zone.depart,
    destination: zone.arrivee,
    bbox,
    ...grille,
  };
  fs.writeFileSync(merFile, JSON.stringify(payload));
  console.log(`${path.basename(merFile)} écrit : ${grille.times.length} heures x ${grille.nx * grille.ny} points à ${grille.dx}° (${Math.round(fs.statSync(merFile).size / 1024)} Ko).`);
}

if (require.main === module) {
  main().catch((e) => {
    console.error("Erreur mer.js :", e.message);
    process.exit(1);
  });
}

module.exports = {
  bboxDepuisPoints,
  arrondirBbox,
  grilleDepuisBbox,
  construireGrilleMer,
  cacheMerValide,
  getGrilleMultiPoints,
  getJson,
  calculerDelaiRetryMarin,
  doitReplierResolution,
  configurationMer,
  modeMer,
  PAS_HAUTE_RES,
  PAS_REPLI,
  MARGE_DEG,
  FORECAST_DAYS,
};
