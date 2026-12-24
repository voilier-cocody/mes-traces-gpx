const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  construireMasqueTerre,
  grilleVentValide,
  grilleMerValide,
  lireGrilleVent,
  lireGrilleMer,
} = require("./routage.js");
const { construireGrille, bboxRouteBrute } = require("./vent.js");
const { construireGrilleMer } = require("./mer.js");
const { cacheMeteoValide } = require("./meteo.js");
const { parseTimeUtcMs } = require("./fraicheur.js");

const REPO = path.join(__dirname, "../../");
const MODELE = "gfs_seamless";
const SOURCE_VENT = "NOAA NOMADS GFS";
const SOURCE_MER = "NOAA NOMADS GFS-Wave";
const SOURCE_METEO = "NOAA NOMADS GFS + GFS-Wave";
const NOMADS_BASE = "https://nomads.ncep.noaa.gov";
const MS_EN_ND = 1.9438444924406046;
const FORECAST_STEP_H = 6;
const FORECAST_HOURS = Number(process.env.NOAA_FORECAST_HOURS || 96);
const CYCLE_DELAY_H = Number(process.env.NOAA_CYCLE_DELAY_H ?? 5);
const MARGE_DEG = 2;
const DELAI_MS = Math.max(0, Number(process.env.NOAA_DELAI_MS ?? 500));
const MAX_TENTATIVES = 6;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const FETCH_TIMEOUT_MS = Math.max(1000, Number(process.env.NOAA_FETCH_TIMEOUT_MS || 120000));
const WGRIB2 = process.env.NOAA_WGRIB2 || "wgrib2";
const PAS_VENT = 0.25;
const PAS_MER = 1 / 6;
const CSV_COLONNES = ["time0", "time1", "time2", "field", "ftime", "level", "longitude", "latitude", "grid-value"];
const MATCH_VENT = ":(UGRD:10 m above ground|VGRD:10 m above ground|GUST:surface):";
const MATCH_MER = ":(WVHGT:surface|WVDIR:surface|WVPER:surface|HTSGW:surface|DIRPW:surface|SWELL:1 in sequence|SWDIR:1 in sequence|SWPER:1 in sequence):";

function lireJson(fichier) {
  try { return JSON.parse(fs.readFileSync(fichier, "utf8")); } catch (e) { return null; }
}

function estSourceNoaa(source) {
  return typeof source === "string" && source.startsWith("NOAA NOMADS");
}

function cyclePourInstant(ms) {
  const d = new Date(ms);
  d.setUTCMinutes(0, 0, 0);
  d.setUTCHours(d.getUTCHours() - (d.getUTCHours() % 6));
  const date = d.toISOString().slice(0, 10).replace(/-/g, "");
  const heure = String(d.getUTCHours()).padStart(2, "0");
  return { id: date + heure, date, heure, ms: d.getTime() };
}

function cycleCible(ms, delaiH = CYCLE_DELAY_H) {
  if (!Number.isFinite(ms) || !Number.isFinite(delaiH) || delaiH < 0) throw new Error("Instant ou délai de cycle NOAA invalide");
  return cyclePourInstant(ms - delaiH * 3600000);
}

function cyclePrecedent(cycle) {
  return cyclePourInstant(cycle.ms - FORECAST_STEP_H * 3600000);
}

function cycleDepuisId(id) {
  const m = /^(\d{4})(\d{2})(\d{2})(00|06|12|18)$/.exec(String(id || ""));
  if (!m) throw new Error(`Cycle NOAA invalide : ${id}`);
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:00:00Z`);
  if (!Number.isFinite(ms)) throw new Error(`Cycle NOAA invalide : ${id}`);
  return cyclePourInstant(ms);
}

function echeancesPrevision(horizonH = FORECAST_HOURS) {
  if (!Number.isInteger(horizonH) || horizonH <= 0 || horizonH > 120 || horizonH % FORECAST_STEP_H !== 0) {
    throw new Error("L’horizon NOAA doit être un multiple de 6 h compris entre 6 et 120 h");
  }
  const out = [];
  for (let h = 0; h <= horizonH; h += FORECAST_STEP_H) out.push(h);
  return out;
}

function pad3(h) {
  return String(h).padStart(3, "0");
}

function fichierVent(cycle, heure) {
  return `gfs.t${cycle.heure}z.pgrb2.0p25.f${pad3(heure)}`;
}

function fichierMer(cycle, heure) {
  return `gfswave.t${cycle.heure}z.global.0p16.f${pad3(heure)}.grib2`;
}

function arrondirBboxNoaa(b, pas) {
  const f = (v) => Math.floor((v - MARGE_DEG) / pas) * pas;
  const c = (v) => Math.ceil((v + MARGE_DEG) / pas) * pas;
  return {
    latMin: f(b.minLat),
    latMax: c(b.maxLat),
    lonMin: f(b.minLon),
    lonMax: c(b.maxLon),
  };
}

function coordonneesFiltre(bbox, produit) {
  const decalage = bbox.lonMax < 0 ? 360 : 0;
  const leftlon = bbox.lonMin + decalage;
  const rightlon = bbox.lonMax + decalage + (produit === "mer" ? PAS_MER : 0);
  if (leftlon < 0 || rightlon > 360 || rightlon <= leftlon) {
    throw new Error("La bbox NOAA traversant le dateline n’est pas supportée par ce prototype");
  }
  const floor6 = (v) => Math.floor((v + 1e-9) * 1e6) / 1e6;
  const ceil6 = (v) => Math.ceil((v - 1e-9) * 1e6) / 1e6;
  return {
    leftlon: String(Number(floor6(leftlon).toFixed(6))),
    rightlon: String(Number(ceil6(rightlon).toFixed(6))),
    toplat: String(Number(ceil6(bbox.latMax).toFixed(6))),
    bottomlat: String(Number(floor6(bbox.latMin).toFixed(6))),
  };
}

function construireUrlFiltre(produit, cycle, heure, bbox) {
  const vent = produit === "vent";
  if (!vent && produit !== "mer") throw new Error(`Produit NOAA inconnu : ${produit}`);
  const params = new URLSearchParams();
  params.set("file", vent ? fichierVent(cycle, heure) : fichierMer(cycle, heure));
  if (vent) {
    params.set("lev_10_m_above_ground", "on");
    params.set("lev_surface", "on");
    params.set("var_UGRD", "on");
    params.set("var_VGRD", "on");
    params.set("var_GUST", "on");
  } else {
    params.set("lev_surface", "on");
    params.set("lev_1_in_sequence", "on");
    params.set("var_WVHGT", "on");
    params.set("var_WVDIR", "on");
    params.set("var_WVPER", "on");
    params.set("var_HTSGW", "on");
    params.set("var_DIRPW", "on");
    params.set("var_SWELL", "on");
    params.set("var_SWDIR", "on");
    params.set("var_SWPER", "on");
  }
  params.set("subregion", "");
  const coords = coordonneesFiltre(bbox, produit);
  for (const [cle, valeur] of Object.entries(coords)) params.set(cle, valeur);
  const dir = vent
    ? `/gfs.${cycle.date}/${cycle.heure}/atmos`
    : `/gfs.${cycle.date}/${cycle.heure}/wave/gridded`;
  params.set("dir", dir);
  const script = vent ? "filter_gfs_0p25_1hr.pl" : "filter_gfswave.pl";
  return `${NOMADS_BASE}/cgi-bin/${script}?${params.toString()}`;
}

function construireUrlsIndex(cycle, heure = FORECAST_HOURS) {
  const base = `${NOMADS_BASE}/pub/data/nccf/com/gfs/prod/gfs.${cycle.date}/${cycle.heure}`;
  return {
    vent: `${base}/atmos/${fichierVent(cycle, heure)}.idx`,
    mer: `${base}/wave/gridded/${fichierMer(cycle, heure)}.idx`,
  };
}

function pause() {
  return DELAI_MS > 0 ? new Promise((resolve) => setTimeout(resolve, DELAI_MS)) : Promise.resolve();
}

function calculerDelaiRetryNoaa(retryAfter, tentative) {
  const delaiEntete = Number(retryAfter);
  if (Number.isFinite(delaiEntete) && delaiEntete > 0) {
    return Math.min(RETRY_MAX_MS, delaiEntete * 1000);
  }
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, tentative - 1));
}

async function fetchAvecRetry(url) {
  for (let tentative = 1; tentative <= MAX_TENTATIVES; tentative++) {
    let response;
    try {
      response = await fetch(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          "User-Agent": "voilier-cocody-meteo/1.0 (https://github.com/voilier-cocody/mes-traces-gpx)",
          "Accept": "application/grib,application/octet-stream,text/plain,*/*",
        },
      });
    } catch (error) {
      if (tentative === MAX_TENTATIVES) throw new Error(`Erreur réseau NOAA après ${tentative} essais : ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, calculerDelaiRetryNoaa(null, tentative)));
      continue;
    }
    if (response.status === 404) return null;
    if ((response.status === 429 || response.status >= 500) && tentative < MAX_TENTATIVES) {
      const retryAfter = response.headers && typeof response.headers.get === "function"
        ? response.headers.get("retry-after")
        : null;
      await new Promise((resolve) => setTimeout(resolve, calculerDelaiRetryNoaa(retryAfter, tentative)));
      continue;
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Erreur NOAA HTTP ${response.status} : ${url}${detail ? ` — ${detail.slice(0, 160)}` : ""}`);
    }
    return Buffer.from(await response.arrayBuffer());
  }
  throw new Error(`Erreur NOAA après ${MAX_TENTATIVES} essais : ${url}`);
}

async function cycleDisponible(cycle) {
  const urls = construireUrlsIndex(cycle);
  const vent = await fetchAvecRetry(urls.vent);
  await pause();
  if (!vent) return false;
  const mer = await fetchAvecRetry(urls.mer);
  return Boolean(mer);
}

function validerGrib(data, url) {
  if (!data || data.length < 8 || data.length > MAX_FILE_BYTES || data.toString("ascii", 0, 4) !== "GRIB" || data[7] !== 2) {
    throw new Error(`Réponse NOAA qui n’est pas un GRIB2 filtré valide : ${url}`);
  }
}

async function telechargerEcheances(produit, cycle, bbox, tmp) {
  const fichiers = [];
  for (const heure of echeancesPrevision()) {
    const url = construireUrlFiltre(produit, cycle, heure, bbox);
    const data = await fetchAvecRetry(url);
    if (!data) throw new Error(`Échéance NOAA absente : ${url}`);
    validerGrib(data, url);
    const fichier = path.join(tmp, `${produit}-f${pad3(heure)}.grib2`);
    fs.writeFileSync(fichier, data);
    fichiers.push({ heure, fichier });
    process.stdout.write(`\rNOAA ${produit} : échéance ${heure} h téléchargée   `);
    await pause();
  }
  process.stdout.write("\n");
  return fichiers;
}

function parserCsv(texte) {
  const lignes = [];
  let ligne = [];
  let champ = "";
  let guillemets = false;
  for (let i = 0; i < texte.length; i++) {
    const c = texte[i];
    if (c === '"') {
      if (guillemets && texte[i + 1] === '"') {
        champ += '"';
        i++;
      } else {
        guillemets = !guillemets;
      }
    } else if (c === "," && !guillemets) {
      ligne.push(champ);
      champ = "";
    } else if ((c === "\n" || c === "\r") && !guillemets) {
      if (c === "\r" && texte[i + 1] === "\n") i++;
      ligne.push(champ);
      champ = "";
      if (ligne.some((v) => v !== "")) lignes.push(ligne);
      ligne = [];
    } else {
      champ += c;
    }
  }
  if (champ || ligne.length) {
    ligne.push(champ);
    if (ligne.some((v) => v !== "")) lignes.push(ligne);
  }
  if (guillemets || lignes.length === 0) throw new Error("CSV wgrib2 incomplet");
  const avecEntete = lignes[0][0] === "time0" && lignes[0].includes("time1");
  const entete = avecEntete ? lignes[0] : CSV_COLONNES;
  const donnees = avecEntete ? lignes.slice(1) : lignes;
  if (donnees.length === 0) throw new Error("CSV wgrib2 incomplet");
  for (const requis of ["time1", "time2", "field", "level", "longitude", "latitude", "grid-value"]) {
    if (!entete.includes(requis)) throw new Error(`Colonne wgrib2 absente : ${requis}`);
  }
  return donnees.map((cols) => {
    if (cols.length !== entete.length) throw new Error("Ligne CSV wgrib2 incomplète");
    return Object.fromEntries(entete.map((cle, i) => [cle, cols[i]]));
  });
}

function decoderFichier(fichier, produit, tmp) {
  const csv = path.join(tmp, `${path.basename(fichier)}.csv`);
  const match = produit === "vent" ? MATCH_VENT : MATCH_MER;
  const result = spawnSync(WGRIB2, [fichier, "-inv", "/dev/null", "-match", match, "-csv_long", csv], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  if (result.error) throw new Error(`Impossible d’exécuter ${WGRIB2} : ${result.error.message}`);
  if (result.status !== 0) throw new Error(`wgrib2 a échoué sur ${path.basename(fichier)} : ${result.stderr || result.stdout}`);
  const rows = parserCsv(fs.readFileSync(csv, "utf8"));
  if (rows.length === 0) throw new Error(`Aucune variable NOAA décodée dans ${path.basename(fichier)}`);
  return rows;
}

function pasProduit(produit) {
  if (produit === "vent") return PAS_VENT;
  if (produit === "mer") return PAS_MER;
  throw new Error(`Produit NOAA inconnu : ${produit}`);
}

function coordonneeNative(valeur, pas) {
  const coordonnee = Number(valeur);
  if (!Number.isFinite(coordonnee)) throw new Error(`Coordonnée GRIB invalide : ${valeur}`);
  const native = Math.round(coordonnee / pas) * pas;
  if (Math.abs(coordonnee - native) > 0.001) throw new Error(`Coordonnée GRIB hors du pas natif : ${valeur}`);
  return native;
}

function longitudePayload(valeur, pas = PAS_VENT) {
  const lon = Number(valeur);
  if (!Number.isFinite(lon) || lon < -180 || lon > 360) throw new Error(`Longitude GRIB invalide : ${valeur}`);
  return coordonneeNative(lon > 180 ? lon - 360 : lon, pas);
}

function coordonneesPayload(row, produit) {
  const pas = pasProduit(produit);
  return {
    lat: coordonneeNative(row.latitude, pas),
    lon: longitudePayload(row.longitude, pas),
  };
}

function cleCoordonnee(lat, lon) {
  return `${Number(lat).toFixed(6)},${Number(lon).toFixed(6)}`;
}

function pasUniforme(valeurs) {
  if (valeurs.length < 2) throw new Error("Grille NOAA à une seule coordonnée");
  const pas = valeurs[1] - valeurs[0];
  if (!(pas > 0)) throw new Error("Grille NOAA non croissante");
  for (let i = 2; i < valeurs.length; i++) {
    if (Math.abs(valeurs[i] - valeurs[i - 1] - pas) > 1e-6) throw new Error("Grille NOAA non régulière");
  }
  return pas;
}

function axeBbox(min, max, pas) {
  const n = Math.round((max - min) / pas);
  if (!Number.isFinite(min) || !Number.isFinite(max) || n < 1 || Math.abs(min + n * pas - max) > 1e-6) {
    throw new Error(`Bbox NOAA incompatible avec le pas ${pas}`);
  }
  return Array.from({ length: n + 1 }, (_, i) => min + i * pas);
}

function coordonneesEtPas(echeances, produit, bbox = null) {
  const lats = new Set();
  const lons = new Set();
  for (const echeance of echeances) {
    for (const row of echeance.rows) {
      const coordonnees = coordonneesPayload(row, produit);
      lats.add(coordonnees.lat);
      lons.add(coordonnees.lon);
    }
  }
  const pas = pasProduit(produit);
  if (bbox) {
    const latitudes = axeBbox(bbox.latMin, bbox.latMax, pas);
    const longitudes = axeBbox(bbox.lonMin, bbox.lonMax, pas);
    const latKeys = new Set(latitudes.map((v) => v.toFixed(6)));
    const lonKeys = new Set(longitudes.map((v) => v.toFixed(6)));
    if ([...lats].some((v) => !latKeys.has(v.toFixed(6))) || [...lons].some((v) => !lonKeys.has(v.toFixed(6)))) {
      throw new Error("Coordonnée GRIB hors de la bbox demandée");
    }
    return { lats: latitudes, lons: longitudes, pas };
  }
  const latitudes = [...lats].sort((a, b) => a - b);
  const longitudes = [...lons].sort((a, b) => a - b);
  const dx = pasUniforme(longitudes);
  const dy = pasUniforme(latitudes);
  if (Math.abs(dx - pas) > 1e-6 || Math.abs(dy - pas) > 1e-6) {
    throw new Error(`Pas GRIB inattendu pour ${produit} : ${dx} x ${dy}`);
  }
  return { lats: latitudes, lons: longitudes, pas };
}

function tempsWgrib(row) {
  const valeur = row.time2 || row.time1;
  const ms = parseTimeUtcMs(String(valeur).replace(" ", "T"));
  if (!Number.isFinite(ms)) throw new Error(`Horaire wgrib2 invalide : ${valeur}`);
  return ms;
}

function identifierTerreNoaa(reponses, nbHeures) {
  const variables = [
    "wind_wave_height", "wind_wave_direction", "swell_wave_height", "swell_wave_direction",
    "_total_wave_height", "_total_wave_direction",
  ];
  return reponses.map((response) => {
    for (let h = 0; h < nbHeures; h++) {
      for (const variable of variables) {
        if (response.hourly[variable][h] !== null) return false;
      }
    }
    return true;
  });
}

function completerPartitionsMer(reponses, nbHeures, masque) {
  const estimations = { windCellsEstimated: 0, swellCellsEstimated: 0, partitionRatioCellsEstimated: 0 };
  for (const response of reponses) {
    const hourly = response.hourly;
    const surTerre = masque && typeof masque.estSurTerre === "function" && masque.estSurTerre(response.latitude, response.longitude, 0);
    if (!surTerre) {
      for (let h = 0; h < nbHeures; h++) {
        const ventH = hourly.wind_wave_height[h];
        const ventD = hourly.wind_wave_direction[h];
        const houleH = hourly.swell_wave_height[h];
        const houleD = hourly.swell_wave_direction[h];
        const totalH = hourly._total_wave_height[h];
        const totalD = hourly._total_wave_direction[h];
        const ventAbsent = ventH === null && ventD === null;
        const houleAbsente = houleH === null && houleD === null;
        const ventPartiel = (ventH === null) !== (ventD === null);
        const houlePartielle = (houleH === null) !== (houleD === null);
        if (ventPartiel || houlePartielle || !Number.isFinite(totalH) || !Number.isFinite(totalD)) continue;
        if (ventAbsent && !houleAbsente && Number.isFinite(houleH)) {
          hourly.wind_wave_height[h] = Math.sqrt(Math.max(0, totalH * totalH - houleH * houleH));
          hourly.wind_wave_direction[h] = totalD;
          estimations.windCellsEstimated++;
        } else if (houleAbsente && !ventAbsent && Number.isFinite(ventH)) {
          hourly.swell_wave_height[h] = Math.sqrt(Math.max(0, totalH * totalH - ventH * ventH));
          hourly.swell_wave_direction[h] = totalD;
          estimations.swellCellsEstimated++;
        }
      }
      const ratiosValides = [];
      for (let h = 0; h < nbHeures; h++) {
        const valeurs = [
          hourly.wind_wave_height[h], hourly.wind_wave_direction[h],
          hourly.swell_wave_height[h], hourly.swell_wave_direction[h],
        ];
        if (!valeurs.every((v) => Number.isFinite(v))) continue;
        const energieVent = valeurs[0] * valeurs[0];
        const energieHoule = valeurs[2] * valeurs[2];
        const energieTotale = energieVent + energieHoule;
        if (energieTotale > 0) ratiosValides.push({ h, ratioVent: energieVent / energieTotale });
      }
      for (let h = 0; h < nbHeures; h++) {
        const ventAbsent = hourly.wind_wave_height[h] === null && hourly.wind_wave_direction[h] === null;
        const houleAbsente = hourly.swell_wave_height[h] === null && hourly.swell_wave_direction[h] === null;
        const totalH = hourly._total_wave_height[h];
        const totalD = hourly._total_wave_direction[h];
        if (!ventAbsent || !houleAbsente || !Number.isFinite(totalH) || !Number.isFinite(totalD)) continue;
        let source = null;
        for (const candidat of ratiosValides) {
          if (candidat.h === h) continue;
          if (!source || Math.abs(candidat.h - h) < Math.abs(source.h - h)) source = candidat;
        }
        if (!source) continue;
        hourly.wind_wave_height[h] = totalH * Math.sqrt(source.ratioVent);
        hourly.wind_wave_direction[h] = totalD;
        hourly.swell_wave_height[h] = totalH * Math.sqrt(1 - source.ratioVent);
        hourly.swell_wave_direction[h] = totalD;
        estimations.windCellsEstimated++;
        estimations.swellCellsEstimated++;
        estimations.partitionRatioCellsEstimated++;
      }
    }
    delete hourly._total_wave_height;
    delete hourly._total_wave_direction;
  }
  return estimations;
}

function construireReponses(echeances, produit, cycle, masque = null, bbox = null) {
  const { lats, lons, pas } = coordonneesEtPas(echeances, produit, bbox);
  const heures = echeancesPrevision();
  const times = heures.map((h) => new Date(cycle.ms + h * 3600000).toISOString().slice(0, 16));
  const indexTemps = new Map(heures.map((h, i) => [cycle.ms + h * 3600000, i]));
  const reponses = [];
  const indexCellules = new Map();
  for (const lat of lats) {
    for (const lon of lons) {
      const hourly = { time: times };
      if (produit === "vent") {
        hourly._u = new Array(heures.length).fill(null);
        hourly._v = new Array(heures.length).fill(null);
        hourly.wind_gusts_10m = new Array(heures.length).fill(null);
      } else {
        for (const variable of [
          "wind_wave_height", "wind_wave_direction", "wind_wave_period",
          "swell_wave_height", "swell_wave_direction", "swell_wave_period",
          "_total_wave_height", "_total_wave_direction",
        ]) {
          hourly[variable] = new Array(heures.length).fill(null);
        }
      }
      const response = { latitude: lat, longitude: lon, hourly };
      indexCellules.set(cleCoordonnee(lat, lon), response);
      reponses.push(response);
    }
  }
  const variablesMer = {
    "WVHGT|surface": "wind_wave_height",
    "WVDIR|surface": "wind_wave_direction",
    "WVPER|surface": "wind_wave_period",
    "HTSGW|surface": "_total_wave_height",
    "DIRPW|surface": "_total_wave_direction",
    "SWELL|1 in sequence": "swell_wave_height",
    "SWDIR|1 in sequence": "swell_wave_direction",
    "SWPER|1 in sequence": "swell_wave_period",
  };
  for (const echeance of echeances) {
    for (const row of echeance.rows) {
      const field = row.field;
      const level = row.level;
      const cleVariable = `${field}|${level}`;
      const ventValide = produit === "vent" && (
        (field === "UGRD" || field === "VGRD") && level === "10 m above ground" || field === "GUST" && level === "surface"
      );
      if (produit === "vent" && !ventValide || produit === "mer" && !variablesMer[cleVariable]) continue;
      const h = indexTemps.get(tempsWgrib(row));
      if (h === undefined) throw new Error(`Horaire GRIB inattendu : ${row.time2 || row.time1}`);
      const coordonnees = coordonneesPayload(row, produit);
      const response = indexCellules.get(cleCoordonnee(coordonnees.lat, coordonnees.lon));
      if (!response) throw new Error("Cellule GRIB hors de la grille décodée");
      const valeur = Number(row["grid-value"]);
      if (!Number.isFinite(valeur)) throw new Error(`Valeur GRIB invalide pour ${cleVariable}`);
      if (produit === "mer") {
        response.hourly[variablesMer[cleVariable]][h] = valeur;
      } else if (field === "GUST") {
        response.hourly.wind_gusts_10m[h] = valeur * MS_EN_ND;
      } else {
        response.hourly[field === "UGRD" ? "_u" : "_v"][h] = valeur;
      }
    }
  }
  if (produit === "vent") {
    for (const response of reponses) {
      response.hourly.wind_speed_10m = new Array(heures.length).fill(null);
      response.hourly.wind_direction_10m = new Array(heures.length).fill(null);
      for (let h = 0; h < heures.length; h++) {
        const u = response.hourly._u[h];
        const v = response.hourly._v[h];
        if (Number.isFinite(u) && Number.isFinite(v)) {
          response.hourly.wind_speed_10m[h] = Math.hypot(u, v) * MS_EN_ND;
          response.hourly.wind_direction_10m[h] = (Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360;
        }
      }
      delete response.hourly._u;
      delete response.hourly._v;
      if (response.hourly.wind_speed_10m.some((v) => !Number.isFinite(v)) ||
        response.hourly.wind_gusts_10m.some((v) => !Number.isFinite(v))) {
        throw new Error(`Grille vent NOAA incomplète à ${response.latitude}, ${response.longitude}`);
      }
    }
  }
  let terreNoaa = [];
  let masqueGrille = masque;
  let estimations = { windCellsEstimated: 0, swellCellsEstimated: 0, partitionRatioCellsEstimated: 0 };
  if (produit === "mer") {
    terreNoaa = identifierTerreNoaa(reponses, heures.length);
    const cellulesTerre = new Set(reponses.filter((r, i) => terreNoaa[i]).map((r) => cleCoordonnee(r.latitude, r.longitude)));
    masqueGrille = {
      estSurTerre: function(lat, lon, margeMn) {
        return cellulesTerre.has(cleCoordonnee(lat, lon)) || Boolean(masque && masque.estSurTerre(lat, lon, margeMn));
      },
    };
    estimations = completerPartitionsMer(reponses, heures.length, masqueGrille);
  }
  return { reponses, lats, lons, pas, times, terreNoaa, masqueGrille, ...estimations };
}

function interpAngle(a, b, f) {
  const delta = ((b - a + 540) % 360) - 180;
  return (a + delta * f + 360) % 360;
}

function interpolerHoraire(grille, variables, cycle, horizonH = FORECAST_HOURS) {
  const heures = echeancesPrevision(horizonH);
  const nbCellules = grille.nx * grille.ny;
  const times = Array.from({ length: horizonH + 1 }, (_, h) => new Date(cycle.ms + h * 3600000).toISOString().slice(0, 16));
  const out = { ...grille, times };
  for (const [variable, angulaire] of Object.entries(variables)) {
    if (!Array.isArray(grille[variable]) || grille[variable].length !== heures.length) {
      throw new Error(`Série NOAA incomplète pour ${variable}`);
    }
    const serie = Array.from({ length: horizonH + 1 }, () => new Array(nbCellules));
    for (let h = 0; h <= horizonH; h++) {
      const position = h / FORECAST_STEP_H;
      const i = Math.min(heures.length - 1, Math.floor(position));
      const j = Math.min(heures.length - 1, i + 1);
      const f = i === j ? 0 : position - i;
      for (let cell = 0; cell < nbCellules; cell++) {
        const a = grille[variable][i][cell];
        const b = grille[variable][j][cell];
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
          serie[h][cell] = null;
          continue;
        }
        const valeur = angulaire ? interpAngle(a, b, f) : a + (b - a) * f;
        serie[h][cell] = Number(valeur.toFixed(6));
      }
    }
    out[variable] = serie;
  }
  return out;
}

function bboxGrille(g) {
  return {
    latMin: g.la1 - (g.ny - 1) * g.dy,
    latMax: g.la1,
    lonMin: g.lo1,
    lonMax: g.lo1 + (g.nx - 1) * g.dx,
  };
}

function cacheNoaaValide(data, brut, maintenantMs, produit) {
  if (!data || !estSourceNoaa(data.source) || !data.cycle_id ||
    data.cycle_step_h !== FORECAST_STEP_H || data.forecast_hours !== FORECAST_HOURS) return false;
  let cycle;
  try { cycle = cycleDepuisId(data.cycle_id); } catch (e) { return false; }
  const cycleDebutMs = parseTimeUtcMs(data.cycle_debut);
  if (!Number.isFinite(cycleDebutMs) || Math.abs(cycleDebutMs - cycle.ms) > 1000) return false;
  const valide = produit === "vent" ? grilleVentValide(data, maintenantMs) : grilleMerValide(data, maintenantMs);
  if (!valide || produit === "vent" && data.modeleMeteo !== MODELE) return false;
  if (produit === "mer" && (!Array.isArray(data.noaa_land_cells) || data.noaa_land_cells_count !== data.noaa_land_cells.length)) return false;
  const bbox = bboxGrille(data);
  const epsilon = 1e-6;
  return bbox.latMin <= brut.minLat - MARGE_DEG + epsilon &&
    bbox.latMax >= brut.maxLat + MARGE_DEG - epsilon &&
    bbox.lonMin <= brut.minLon - MARGE_DEG + epsilon &&
    bbox.lonMax >= brut.maxLon + MARGE_DEG - epsilon;
}

function round(valeur, digits) {
  if (typeof valeur !== "number" || !Number.isFinite(valeur)) return null;
  const facteur = 10 ** digits;
  return Math.round(valeur * facteur) / facteur;
}

function construireMeteo(position, vent, mer, cycle, maintenantMs, runId) {
  const grilleVent = lireGrilleVent(maintenantMs, vent);
  const grilleMer = lireGrilleMer(maintenantMs, mer);
  if (!grilleVent || !grilleMer || !grilleVent.couvre(position.latitude, position.longitude) || !grilleMer.couvre(position.latitude, position.longitude)) {
    throw new Error("La position n’est pas couverte par les grilles NOAA");
  }
  const hourly = vent.times.map((time, h) => {
    const v = grilleVent.ventAuPoint(position.latitude, position.longitude, h);
    const m = grilleMer.merAuTemps(position.latitude, position.longitude, parseTimeUtcMs(time));
    return {
      time,
      wind_speed_kn: round(v.tws, 1),
      wind_direction: round(v.wdir, 0),
      wind_gusts_kn: round(v.gusts, 1),
      wave_height_m: round(m.wave, 2),
      wave_direction: round(m.waveDir, 0),
      wave_period_s: round(m.wavePeriod, 1),
      swell_height_m: round(m.swell, 2),
      swell_direction: round(m.swellDir, 0),
      swell_period_s: round(m.swellPeriod, 1),
    };
  });
  const index = Math.max(0, Math.min(hourly.length - 1, Math.floor((maintenantMs - cycle.ms) / 3600000)));
  const current = { ...hourly[index], sea_surface_temperature_c: null };
  return {
    latitude: position.latitude,
    longitude: position.longitude,
    updatedAt: new Date(maintenantMs).toISOString(),
    runId: runId || null,
    source: SOURCE_METEO,
    cycle_id: cycle.id,
    cycle_debut: new Date(cycle.ms).toISOString(),
    cycle_step_h: FORECAST_STEP_H,
    forecast_hours: FORECAST_HOURS,
    modeles_disponibles: [MODELE],
    current,
    hourly,
  };
}

function ecrireJsonAtomique(fichier, data, pretty = false) {
  const tmp = `${fichier}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, pretty ? 2 : 0));
  fs.renameSync(tmp, fichier);
}

function meteoCacheValide(data, position, cycle, maintenantMs) {
  return Boolean(data && data.source === SOURCE_METEO && data.cycle_id === cycle.id &&
    data.cycle_step_h === FORECAST_STEP_H && data.forecast_hours === FORECAST_HOURS &&
    Array.isArray(data.hourly) && data.hourly.length === FORECAST_HOURS + 1 &&
    Array.isArray(data.modeles_disponibles) && data.modeles_disponibles.length === 1 &&
    data.modeles_disponibles[0] === MODELE && cacheMeteoValide(data, position, maintenantMs));
}

function assurerMeteo(position, vent, mer, cycle, maintenantMs, runId, meteoFile) {
  const cache = lireJson(meteoFile);
  if (meteoCacheValide(cache, position, cycle, maintenantMs)) return false;
  const meteo = construireMeteo(position, vent, mer, cycle, maintenantMs, runId);
  ecrireJsonAtomique(meteoFile, meteo, true);
  return true;
}

async function telechargerEtPublier(cycle, brut, position, maintenantMs, fichiers) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "noaa-nomads-"));
  try {
    const bboxVent = arrondirBboxNoaa(brut, PAS_VENT);
    const bboxMer = arrondirBboxNoaa(brut, PAS_MER);
    const nbEcheances = echeancesPrevision().length;
    console.log(`Nouveau cycle NOAA ${cycle.id} : ${nbEcheances} échéances vent + ${nbEcheances} échéances mer, bbox ${JSON.stringify({ vent: bboxVent, mer: bboxMer })}`);
    const fichiersVent = await telechargerEcheances("vent", cycle, bboxVent, tmp);
    const fichiersMer = await telechargerEcheances("mer", cycle, bboxMer, tmp);
    const echeancesVent = fichiersVent.map((f) => ({ heure: f.heure, rows: decoderFichier(f.fichier, "vent", tmp) }));
    const echeancesMer = fichiersMer.map((f) => ({ heure: f.heure, rows: decoderFichier(f.fichier, "mer", tmp) }));
    const masque = construireMasqueTerre();
    const ventBrut = construireReponses(echeancesVent, "vent", cycle, null, bboxVent);
    const merBrut = construireReponses(echeancesMer, "mer", cycle, masque, bboxMer);
    const grilleVent = construireGrille(ventBrut.reponses, ventBrut.lats, ventBrut.lons, ventBrut.pas);
    const grilleMer = construireGrilleMer(merBrut.reponses, merBrut.lats, merBrut.lons, merBrut.pas, merBrut.masqueGrille);
    if (!grilleVent || !grilleMer) {
      throw new Error(`Grilles NOAA incomplètes après décodage (vent ${Boolean(grilleVent)}, mer ${Boolean(grilleMer)}, terre NOAA ${merBrut.terreNoaa.filter(Boolean).length})`);
    }
    const terreNoaaCellules = merBrut.reponses.flatMap((response, index) => {
      if (!merBrut.terreNoaa[index]) return [];
      const i = Math.round((response.longitude - merBrut.lons[0]) / merBrut.pas);
      const j = merBrut.lats.length - 1 - Math.round((response.latitude - merBrut.lats[0]) / merBrut.pas);
      if (i < 0 || i >= grilleMer.nx || j < 0 || j >= grilleMer.ny) throw new Error("Cellule terre NOAA hors de la grille");
      return [j * grilleMer.nx + i];
    }).sort((a, b) => a - b);
    grilleMer.noaa_land_cells = terreNoaaCellules;
    grilleMer.noaa_land_cells_count = terreNoaaCellules.length;
    grilleMer.wind_wave_cells_estimated = merBrut.windCellsEstimated;
    grilleMer.wind_wave_estimation_method = "energy_difference_dirpw";
    grilleMer.swell_cells_estimated = merBrut.swellCellsEstimated;
    grilleMer.swell_estimation_method = "energy_difference_dirpw";
    grilleMer.partition_ratio_cells_estimated = merBrut.partitionRatioCellsEstimated;
    grilleMer.partition_ratio_estimation_method = "nearest_valid_energy_ratio_dirpw";
    const ventHoraire = interpolerHoraire(grilleVent, { u: false, v: false, gusts: false }, cycle);
    const variablesMerHoraire = {
      wind_wave_height: false,
      wind_wave_direction: true,
      swell_wave_height: false,
      swell_wave_direction: true,
    };
    for (const variable of ["wind_wave_period", "swell_wave_period"]) {
      if (Array.isArray(grilleMer[variable])) variablesMerHoraire[variable] = false;
    }
    const merHoraire = interpolerHoraire(grilleMer, variablesMerHoraire, cycle);
    const runId = process.env.GITHUB_RUN_ID || null;
    const destination = lireJson(path.join(REPO, "destination.json"));
    const arrivee = destination && destination.active === true &&
      typeof destination.latitude === "number" && typeof destination.longitude === "number"
      ? { latitude: destination.latitude, longitude: destination.longitude }
      : { latitude: position.latitude, longitude: position.longitude };
    const commun = {
      updatedAt: new Date(maintenantMs).toISOString(),
      runId,
      cycle_id: cycle.id,
      cycle_debut: new Date(cycle.ms).toISOString(),
      cycle_step_h: FORECAST_STEP_H,
      forecast_hours: FORECAST_HOURS,
    };
    const zone = {
      depart: { latitude: position.latitude, longitude: position.longitude },
      destination: arrivee,
    };
    const vent = {
      ...commun,
      source: SOURCE_VENT,
      modeleMeteo: MODELE,
      bbox: bboxGrille(ventHoraire),
      ...ventHoraire,
    };
    const mer = {
      ...commun,
      source: SOURCE_MER,
      ...zone,
      bbox: bboxGrille(merHoraire),
      ...merHoraire,
      periodes_verifiees: true,
    };
    if (!cacheNoaaValide(vent, brut, maintenantMs, "vent") || !cacheNoaaValide(mer, brut, maintenantMs, "mer")) {
      throw new Error("Les grilles NOAA décodées ne couvrent pas toute la zone de routage");
    }
    const nbPeriodes = (variable) => Array.isArray(mer[variable])
      ? mer[variable].reduce((total, ligne) => total + ligne.filter((valeur) => Number.isFinite(valeur)).length, 0)
      : 0;
    console.log(`Périodes NOAA : ${nbPeriodes("wind_wave_period")} valeurs vagues, ${nbPeriodes("swell_wave_period")} valeurs houle.`);
    const meteo = construireMeteo(position, vent, mer, cycle, maintenantMs, runId);
    ecrireJsonAtomique(fichiers.vent, vent);
    ecrireJsonAtomique(fichiers.mer, mer);
    ecrireJsonAtomique(fichiers.meteo, meteo, true);
    console.log(`Cycle NOAA ${cycle.id} publié : ${vent.times.length} horaires, vent ${vent.nx}x${vent.ny}, mer ${mer.nx}x${mer.ny}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const maintenantMs = Number(process.env.NOAA_NOW_MS || Date.now());
  if (!Number.isFinite(maintenantMs)) throw new Error("Instant NOAA invalide");
  const position = lireJson(path.join(REPO, "position.json"));
  if (!position || typeof position.latitude !== "number" || typeof position.longitude !== "number") {
    throw new Error("position.json ne contient pas de coordonnées valides");
  }
  const brut = bboxRouteBrute();
  if (!brut) throw new Error("Impossible de déterminer la bbox de routage");
  const fichiers = {
    vent: path.join(REPO, `vent-${MODELE}.json`),
    mer: path.join(REPO, "mer.json"),
    meteo: path.join(REPO, "meteo.json"),
  };
  const ventCache = lireJson(fichiers.vent);
  const merCache = lireJson(fichiers.mer);
  const memeCycle = Boolean(ventCache && merCache && ventCache.cycle_id && ventCache.cycle_id === merCache.cycle_id);
  const cachesValides = memeCycle && cacheNoaaValide(ventCache, brut, maintenantMs, "vent") && cacheNoaaValide(merCache, brut, maintenantMs, "mer");
  const periodesARefresh = Boolean(cachesValides && merCache.periodes_verifiees !== true &&
    (!Array.isArray(merCache.wind_wave_period) || !Array.isArray(merCache.swell_wave_period)));
  let cycleCache = null;
  if (memeCycle) {
    try { cycleCache = cycleDepuisId(ventCache.cycle_id); } catch (e) { cycleCache = null; }
  }
  const cible = cycleCible(maintenantMs);
  if (periodesARefresh) {
    console.log(`Cycle NOAA ${cycleCache.id} antérieur aux périodes : nouvelle tentative de téléchargement.`);
  }
  if (cachesValides && cycleCache.ms >= cible.ms && !periodesARefresh) {
    console.log(`Cycle NOAA ${cycleCache.id} déjà en cache et valide : aucun appel NOMADS.`);
    assurerMeteo(position, ventCache, merCache, cycleCache, maintenantMs, process.env.GITHUB_RUN_ID || null, fichiers.meteo);
    return;
  }
  let cycle = cible;
  for (let tentative = 0; tentative < 3; tentative++) {
    if (cycleCache && cycle.ms < cycleCache.ms) break;
    console.log(`Recherche du cycle NOAA ${cycle.id} (index de la dernière échéance)`);
    if (await cycleDisponible(cycle)) {
      await telechargerEtPublier(cycle, brut, position, maintenantMs, fichiers);
      return;
    }
    if (cachesValides) {
      console.warn(`Cycle ${cycle.id} pas encore complet ; conservation du cache ${cycleCache.id}, aucun téléchargement.`);
      assurerMeteo(position, ventCache, merCache, cycleCache, maintenantMs, process.env.GITHUB_RUN_ID || null, fichiers.meteo);
      return;
    }
    if (cycleCache && cycle.id === cycleCache.id) break;
    cycle = cyclePrecedent(cycle);
  }
  throw new Error("Aucun cycle NOAA complet et aucun cache NOAA valide disponible");
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Erreur NOAA NOMADS :", error.message);
    process.exit(1);
  });
}

module.exports = {
  MS_EN_ND,
  FORECAST_STEP_H,
  FORECAST_HOURS,
  MARGE_DEG,
  PAS_VENT,
  PAS_MER,
  estSourceNoaa,
  cyclePourInstant,
  cycleCible,
  cyclePrecedent,
  cycleDepuisId,
  echeancesPrevision,
  arrondirBboxNoaa,
  construireUrlFiltre,
  construireUrlsIndex,
  parserCsv,
  construireReponses,
  interpolerHoraire,
  interpAngle,
  bboxGrille,
  cacheNoaaValide,
  construireMeteo,
  round,
  MAX_TENTATIVES,
  calculerDelaiRetryNoaa,
  fetchAvecRetry,
  main,
};
