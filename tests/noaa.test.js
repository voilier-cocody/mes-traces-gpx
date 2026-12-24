const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("path");
const noaa = require("../.github/scripts/noaa.js");
const { construireGrille } = require("../.github/scripts/vent.js");
const { construireGrilleMer } = require("../.github/scripts/mer.js");
const { estDonneeFraiche, estSourceNoaa, lireGrilleMer, combinerMasqueMer } = require("../.github/scripts/routage.js");

const CYCLE = noaa.cycleDepuisId("2026122100");

function reponseNoaa(status, body = "", headers = {}) {
  const bytes = new TextEncoder().encode(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (nom) => headers[nom.toLowerCase()] ?? null },
    text: async () => body,
    arrayBuffer: async () => bytes.buffer,
  };
}

function mockerDelaisNoaa(t, delais) {
  const original = global.setTimeout;
  t.after(() => { global.setTimeout = original; });
  global.setTimeout = (fn, ms) => {
    delais.push(ms);
    fn();
    return null;
  };
}

function dateWgrib(ms) {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
}

function row(field, level, lat, lon, value, ms) {
  return {
    time1: dateWgrib(ms),
    time2: dateWgrib(ms),
    field,
    level,
    longitude: String(lon),
    latitude: String(lat),
    "grid-value": String(value),
  };
}

function echeancesVides() {
  return noaa.echeancesPrevision().map((heure) => ({ heure, rows: [] }));
}

function cellule(data, lat, lon) {
  const response = data.reponses.find((r) => Math.abs(r.latitude - lat) < 1e-9 && Math.abs(r.longitude - lon) < 1e-9);
  assert.ok(response, `Cellule absente : ${lat}, ${lon}`);
  return response;
}

test("calcule les cycles NOAA de 6 h et le cycle cible avec délai de publication", () => {
  assert.equal(noaa.cyclePourInstant(Date.parse("2026-12-21T05:59:59Z")).id, "2026122100");
  assert.equal(noaa.cyclePourInstant(Date.parse("2026-12-21T06:00:00Z")).id, "2026122106");
  assert.equal(noaa.cycleCible(Date.parse("2026-12-21T06:18:00Z"), 5).id, "2026122100");
  assert.equal(noaa.cycleCible(Date.parse("2026-12-21T00:18:00Z"), 5).id, "2026122018");
  assert.equal(noaa.cyclePrecedent(CYCLE).id, "2026122018");
  assert.equal(noaa.cycleDepuisId(CYCLE.id).ms, CYCLE.ms);
  assert.throws(() => noaa.cycleDepuisId("2026122103"), /Cycle NOAA invalide/);
});

test("calcule le backoff NOAA exponentiel, plafonné et Retry-After", () => {
  assert.equal(noaa.calculerDelaiRetryNoaa(null, 1), 1000);
  assert.equal(noaa.calculerDelaiRetryNoaa(null, 2), 2000);
  assert.equal(noaa.calculerDelaiRetryNoaa(null, 5), 16000);
  assert.equal(noaa.calculerDelaiRetryNoaa(null, 6), 30000);
  assert.equal(noaa.calculerDelaiRetryNoaa("2", 1), 2000);
  assert.equal(noaa.calculerDelaiRetryNoaa("120", 1), 30000);
  assert.equal(noaa.calculerDelaiRetryNoaa("0", 2), 2000);
});

test("réessaie un 503 NOAA avec backoff avant de réussir", async (t) => {
  const delais = [];
  mockerDelaisNoaa(t, delais);
  const fetchOriginal = global.fetch;
  t.after(() => { global.fetch = fetchOriginal; });
  let appels = 0;
  global.fetch = async () => {
    appels += 1;
    return reponseNoaa(appels < 4 ? 503 : 200, appels < 4 ? "indisponible" : "GRIB2");
  };

  const data = await noaa.fetchAvecRetry("https://example.test/gfs");
  assert.equal(appels, 4);
  assert.deepEqual(delais, [1000, 2000, 4000]);
  assert.equal(data.toString(), "GRIB2");
});

test("épuise six essais NOAA en conservant le détail HTTP", async (t) => {
  const delais = [];
  mockerDelaisNoaa(t, delais);
  const fetchOriginal = global.fetch;
  t.after(() => { global.fetch = fetchOriginal; });
  let appels = 0;
  global.fetch = async () => {
    appels += 1;
    return reponseNoaa(503, "panne NOAA");
  };

  await assert.rejects(() => noaa.fetchAvecRetry("https://example.test/gfs"), /Erreur NOAA HTTP 503.*panne NOAA/);
  assert.equal(appels, noaa.MAX_TENTATIVES);
  assert.deepEqual(delais, [1000, 2000, 4000, 8000, 16000]);
});

test("réessaie une erreur réseau NOAA avec le même backoff", async (t) => {
  const delais = [];
  mockerDelaisNoaa(t, delais);
  const fetchOriginal = global.fetch;
  t.after(() => { global.fetch = fetchOriginal; });
  let appels = 0;
  global.fetch = async () => {
    appels += 1;
    if (appels === 1) throw new TypeError("fetch failed");
    return reponseNoaa(200, "GRIB2");
  };

  const data = await noaa.fetchAvecRetry("https://example.test/gfs");
  assert.equal(appels, 2);
  assert.deepEqual(delais, [1000]);
  assert.equal(data.toString(), "GRIB2");
});

test("ne réessaie pas les erreurs NOAA 400 et 404", async (t) => {
  const fetchOriginal = global.fetch;
  t.after(() => { global.fetch = fetchOriginal; });
  const statuts = [400, 404];
  let appels = 0;
  global.fetch = async () => {
    appels += 1;
    return reponseNoaa(statuts.shift(), "réponse NOAA");
  };

  await assert.rejects(() => noaa.fetchAvecRetry("https://example.test/gfs"), /Erreur NOAA HTTP 400/);
  assert.equal(await noaa.fetchAvecRetry("https://example.test/gfs"), null);
  assert.equal(appels, 2);
});

test("limite les échéances à un pas de 6 h sur au plus 120 h", () => {
  const heures = noaa.echeancesPrevision(96);
  assert.equal(heures.length, 17);
  assert.equal(heures[0], 0);
  assert.equal(heures[heures.length - 1], 96);
  assert.deepEqual(noaa.echeancesPrevision(12), [0, 6, 12]);
  assert.throws(() => noaa.echeancesPrevision(97), /multiple de 6 h/);
  assert.throws(() => noaa.echeancesPrevision(126), /multiple de 6 h/);
});

test("construit les filtres GRIB et les index de disponibilité NOAA", () => {
  const bbox = { latMin: 41, latMax: 45, lonMin: 3, lonMax: 7 };
  const vent = new URL(noaa.construireUrlFiltre("vent", CYCLE, 6, bbox));
  assert.equal(vent.pathname, "/cgi-bin/filter_gfs_0p25_1hr.pl");
  assert.equal(vent.searchParams.get("file"), "gfs.t00z.pgrb2.0p25.f006");
  assert.equal(vent.searchParams.get("lev_10_m_above_ground"), "on");
  assert.equal(vent.searchParams.get("lev_surface"), "on");
  assert.equal(vent.searchParams.get("var_UGRD"), "on");
  assert.equal(vent.searchParams.get("var_VGRD"), "on");
  assert.equal(vent.searchParams.get("var_GUST"), "on");
  assert.equal(vent.searchParams.get("dir"), "/gfs.20261221/00/atmos");
  assert.equal(vent.searchParams.get("leftlon"), "3");
  assert.equal(vent.searchParams.get("rightlon"), "7");

  const mer = new URL(noaa.construireUrlFiltre("mer", CYCLE, 6, bbox));
  assert.equal(mer.pathname, "/cgi-bin/filter_gfswave.pl");
  assert.equal(mer.searchParams.get("file"), "gfswave.t00z.global.0p16.f006.grib2");
  assert.equal(mer.searchParams.get("all_lev"), null);
  assert.equal(mer.searchParams.get("lev_surface"), "on");
  assert.equal(mer.searchParams.get("lev_1_in_sequence"), "on");
  assert.equal(mer.searchParams.get("var_HTSGW"), "on");
  assert.equal(mer.searchParams.get("var_DIRPW"), "on");
  assert.equal(mer.searchParams.get("var_SWELL"), "on");
  assert.equal(mer.searchParams.get("var_SWDIR"), "on");
  assert.equal(mer.searchParams.get("var_WVPER"), "on");
  assert.equal(mer.searchParams.get("var_SWPER"), "on");
  assert.equal(mer.searchParams.get("rightlon"), "7.166667");
  assert.equal(mer.searchParams.get("dir"), "/gfs.20261221/00/wave/gridded");

  const index = noaa.construireUrlsIndex(CYCLE, 96);
  assert.match(index.vent, /gfs\.20261221\/00\/atmos\/gfs\.t00z\.pgrb2\.0p25\.f096\.idx$/);
  assert.match(index.mer, /gfs\.20261221\/00\/wave\/gridded\/gfswave\.t00z\.global\.0p16\.f096\.grib2\.idx$/);
  assert.throws(() => noaa.construireUrlFiltre("vent", CYCLE, 6, { ...bbox, lonMin: -1, lonMax: 1 }), /dateline/);
});

test("parse le CSV long de wgrib2 avec guillemets et CRLF", () => {
  const texte = '"time0","time1","time2","field","ftime","level",longitude,latitude,grid-value\r\n' +
    '"2026-12-21 00:00:00","2026-12-21 06:00:00","2026-12-21 06:00:00","UGRD","6 hour fcst","10 m above ground",5,43,1.25\r\n' +
    '"2026-12-21 00:00:00","2026-12-21 06:00:00","2026-12-21 06:00:00","A""B","6 hour fcst","niveau, spécial",6,44,-2\r\n';
  const rows = noaa.parserCsv(texte);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].field, "UGRD");
  assert.equal(rows[0].level, "10 m above ground");
  assert.equal(rows[0]["grid-value"], "1.25");
  assert.equal(rows[1].field, 'A"B');
  assert.equal(rows[1].level, "niveau, spécial");
  const sansEntete = texte.split("\r\n").slice(1).join("\n");
  assert.deepEqual(noaa.parserCsv(sansEntete), rows);
  assert.throws(() => noaa.parserCsv('"time0","time1"\n"2026","2026"'), /Colonne wgrib2 absente/);
});

test("convertit UGRD/VGRD et GUST en nœuds dans une grille orientée nord-ouest", () => {
  const echeances = echeancesVides();
  const lats = [43, 43 + noaa.PAS_VENT];
  const lons = [5, 5 + noaa.PAS_VENT];
  for (const echeance of echeances) {
    const ms = CYCLE.ms + echeance.heure * 3600000;
    for (const lat of lats) {
      for (const lon of lons) {
        echeance.rows.push(
          row("UGRD", "10 m above ground", lat, lon, 3, ms),
          row("VGRD", "10 m above ground", lat, lon, 4, ms),
          row("GUST", "surface", lat, lon, 10, ms)
        );
      }
    }
  }
  const data = noaa.construireReponses(echeances, "vent", CYCLE);
  assert.deepEqual(data.lats, lats);
  assert.deepEqual(data.lons, lons);
  assert.equal(data.pas, noaa.PAS_VENT);
  assert.equal(data.times.length, 17);
  const grille = construireGrille(data.reponses, data.lats, data.lons, data.pas);
  assert.ok(grille);
  assert.equal(grille.la1, lats[1]);
  assert.equal(grille.lo1, lons[0]);
  assert.ok(Math.abs(grille.u[0][0] - 3 * noaa.MS_EN_ND) < 1e-9);
  assert.ok(Math.abs(grille.v[0][0] - 4 * noaa.MS_EN_ND) < 1e-9);
  assert.ok(Math.abs(grille.gusts[0][0] - 10 * noaa.MS_EN_ND) < 1e-9);
  const response = data.reponses.find((r) => r.latitude === 43 && r.longitude === 5);
  assert.ok(Math.abs(response.hourly.wind_speed_10m[0] - 5 * noaa.MS_EN_ND) < 1e-9);
  assert.ok(Math.abs(response.hourly.wind_direction_10m[0] - 216.869897) < 1e-5);
  echeances[0].rows = echeances[0].rows.filter((r) => !(r.field === "GUST" && r.latitude === "43" && r.longitude === "5"));
  assert.throws(() => noaa.construireReponses(echeances, "vent", CYCLE), /Grille vent NOAA incomplète/);
});

test("retient uniquement la première partition de houle et refuse un trou en mer", () => {
  const echeances = echeancesVides();
  const lats = [43, 43 + noaa.PAS_MER];
  const lons = [5, 5 + noaa.PAS_MER];
  for (const echeance of echeances) {
    const ms = CYCLE.ms + echeance.heure * 3600000;
    for (const lat of lats) {
      for (const lon of lons) {
        echeance.rows.push(
          row("WVHGT", "surface", lat, lon, 1.5, ms),
          row("WVDIR", "surface", lat, lon, 350, ms),
          row("WVPER", "surface", lat, lon, 8, ms),
          row("HTSGW", "surface", lat, lon, Math.hypot(1.5, 0.8), ms),
          row("DIRPW", "surface", lat, lon, 30, ms),
          row("SWELL", "1 in sequence", lat, lon, 0.8, ms),
          row("SWELL", "2 in sequence", lat, lon, 9, ms),
          row("SWDIR", "1 in sequence", lat, lon, 10, ms),
          row("SWDIR", "2 in sequence", lat, lon, 200, ms),
          row("SWPER", "1 in sequence", lat, lon, 12, ms),
          row("SWPER", "2 in sequence", lat, lon, 99, ms)
        );
      }
    }
  }
  const data = noaa.construireReponses(echeances, "mer", CYCLE);
  const response = data.reponses.find((r) => r.latitude === 43 && r.longitude === 5);
  assert.ok(response.hourly.swell_wave_height.every((v) => v === 0.8));
  assert.ok(response.hourly.swell_wave_direction.every((v) => v === 10));
  assert.ok(response.hourly.wind_wave_period.every((v) => v === 8));
  assert.ok(response.hourly.swell_wave_period.every((v) => v === 12));
  assert.equal(data.swellCellsEstimated, 0);
  const grille = construireGrilleMer(data.reponses, data.lats, data.lons, data.pas);
  assert.ok(grille);
  assert.equal(grille.swell_wave_height[0][0], 0.8);
  assert.equal(grille.wind_wave_period[0][0], 8);
  assert.equal(grille.swell_wave_period[0][0], 12);

  echeances[0].rows = echeances[0].rows.filter((r) =>
    !(r.field === "WVHGT" && r.latitude === "43" && r.longitude === "5")
  );
  const incomplet = noaa.construireReponses(echeances, "mer", CYCLE);
  assert.equal(construireGrilleMer(incomplet.reponses, incomplet.lats, incomplet.lons, incomplet.pas), null);
});

test("estime une partition absente depuis le total sans masquer une partition partielle", () => {
  const echeances = echeancesVides();
  const lats = [43, 43 + noaa.PAS_MER];
  const lons = [5, 5 + noaa.PAS_MER];
  for (const echeance of echeances) {
    const ms = CYCLE.ms + echeance.heure * 3600000;
    for (const lat of lats) {
      for (const lon of lons) {
        const directe = lat === lats[0] && lon === lons[0];
        echeance.rows.push(
          row("WVHGT", "surface", lat, lon, 3, ms),
          row("WVDIR", "surface", lat, lon, 200, ms),
          row("HTSGW", "surface", lat, lon, directe ? Math.hypot(3, 1) : 5, ms),
          row("DIRPW", "surface", lat, lon, 250, ms)
        );
        if (directe) {
          echeance.rows.push(
            row("SWELL", "1 in sequence", lat, lon, 1, ms),
            row("SWDIR", "1 in sequence", lat, lon, 10, ms)
          );
        }
      }
    }
  }
  const data = noaa.construireReponses(echeances, "mer", CYCLE, { estSurTerre: () => false });
  const directe = cellule(data, lats[0], lons[0]);
  const estimee = cellule(data, lats[0], lons[1]);
  assert.ok(directe.hourly.swell_wave_height.every((v) => v === 1));
  assert.ok(directe.hourly.swell_wave_direction.every((v) => v === 10));
  assert.ok(estimee.hourly.swell_wave_height.every((v) => Math.abs(v - 4) < 1e-9));
  assert.ok(estimee.hourly.swell_wave_direction.every((v) => v === 250));
  assert.equal(data.swellCellsEstimated, 3 * 17);
  assert.equal(estimee.hourly._total_wave_height, undefined);

  const terre = noaa.construireReponses(echeances, "mer", CYCLE, { estSurTerre: () => true });
  assert.equal(terre.swellCellsEstimated, 0);
  const celluleTerre = cellule(terre, lats[0], lons[1]);
  assert.ok(celluleTerre.hourly.swell_wave_height.every((v) => v === null));

  echeances[0].rows.push(row("SWELL", "1 in sequence", lats[0], lons[1], 2, CYCLE.ms));
  const partiel = noaa.construireReponses(echeances, "mer", CYCLE, { estSurTerre: () => false });
  const partitionPartielle = cellule(partiel, lats[0], lons[1]);
  assert.equal(partitionPartielle.hourly.swell_wave_height[0], 2);
  assert.equal(partitionPartielle.hourly.swell_wave_direction[0], null);
  assert.equal(partiel.swellCellsEstimated, 3 * 17 - 1);
});

test("estime la partition vent absente et refuse une double absence", () => {
  const echeances = echeancesVides();
  const lats = [43, 43 + noaa.PAS_MER];
  const lons = [5, 5 + noaa.PAS_MER];
  for (const echeance of echeances) {
    const ms = CYCLE.ms + echeance.heure * 3600000;
    for (const lat of lats) {
      for (const lon of lons) {
        const doubleAbsence = lat === lats[1] && lon === lons[1];
        const ventAbsent = doubleAbsence || (lat === lats[0] && lon === lons[1]);
        const houleAbsente = doubleAbsence || (lat === lats[1] && lon === lons[0]);
        const total = lat === lats[1] ? 5 : Math.hypot(3, 1);
        echeance.rows.push(
          row("HTSGW", "surface", lat, lon, total, ms),
          row("DIRPW", "surface", lat, lon, 250, ms)
        );
        if (!ventAbsent) {
          echeance.rows.push(
            row("WVHGT", "surface", lat, lon, 3, ms),
            row("WVDIR", "surface", lat, lon, 200, ms)
          );
        }
        if (!houleAbsente) {
          echeance.rows.push(
            row("SWELL", "1 in sequence", lat, lon, 1, ms),
            row("SWDIR", "1 in sequence", lat, lon, 10, ms)
          );
        }
      }
    }
  }
  const data = noaa.construireReponses(echeances, "mer", CYCLE, { estSurTerre: () => false });
  const directe = cellule(data, lats[0], lons[0]);
  const ventEstime = cellule(data, lats[0], lons[1]);
  const houleEstimee = cellule(data, lats[1], lons[0]);
  const doubleAbsence = cellule(data, lats[1], lons[1]);
  assert.ok(directe.hourly.wind_wave_direction.every((v) => v === 200));
  assert.ok(directe.hourly.swell_wave_direction.every((v) => v === 10));
  assert.ok(ventEstime.hourly.wind_wave_height.every((v) => Math.abs(v - 3) < 1e-9));
  assert.ok(ventEstime.hourly.wind_wave_direction.every((v) => v === 250));
  assert.ok(houleEstimee.hourly.swell_wave_height.every((v) => Math.abs(v - 4) < 1e-9));
  assert.ok(houleEstimee.hourly.swell_wave_direction.every((v) => v === 250));
  assert.ok(doubleAbsence.hourly.wind_wave_height.every((v) => v === null));
  assert.ok(doubleAbsence.hourly.swell_wave_height.every((v) => v === null));
  assert.equal(data.windCellsEstimated, 17);
  assert.equal(data.swellCellsEstimated, 17);
  assert.equal(construireGrilleMer(data.reponses, data.lats, data.lons, data.pas, data.masqueGrille), null);
});

test("estime un trou intermittent de partitions depuis le ratio valide le plus proche", () => {
  const echeances = echeancesVides();
  const lats = [43, 43 + noaa.PAS_MER];
  const lons = [5, 5 + noaa.PAS_MER];
  const bbox = { latMin: lats[0], latMax: lats[1], lonMin: lons[0], lonMax: lons[1] };
  for (const echeance of echeances) {
    const ms = CYCLE.ms + echeance.heure * 3600000;
    for (const lat of lats) {
      for (const lon of lons) {
        const totalSeul = echeance.heure === 96 && lat === lats[0] && lon === lons[0];
        echeance.rows.push(
          row("HTSGW", "surface", lat, lon, totalSeul ? 0.5 : Math.hypot(3, 1), ms),
          row("DIRPW", "surface", lat, lon, totalSeul ? 250 : 30, ms)
        );
        if (!totalSeul) {
          echeance.rows.push(
            row("WVHGT", "surface", lat, lon, 3, ms),
            row("WVDIR", "surface", lat, lon, 200, ms),
            row("SWELL", "1 in sequence", lat, lon, 1, ms),
            row("SWDIR", "1 in sequence", lat, lon, 10, ms)
          );
        }
      }
    }
  }

  const data = noaa.construireReponses(echeances, "mer", CYCLE, { estSurTerre: () => false }, bbox);
  const grille = construireGrilleMer(data.reponses, data.lats, data.lons, data.pas, data.masqueGrille);
  assert.ok(grille);
  const cible = cellule(data, lats[0], lons[0]);
  assert.ok(Math.abs(cible.hourly.wind_wave_height[16] - 0.5 * Math.sqrt(0.9)) < 1e-9);
  assert.ok(Math.abs(cible.hourly.swell_wave_height[16] - 0.5 * Math.sqrt(0.1)) < 1e-9);
  assert.equal(cible.hourly.wind_wave_direction[16], 250);
  assert.equal(cible.hourly.swell_wave_direction[16], 250);
  assert.equal(data.partitionRatioCellsEstimated, 1);
  assert.equal(data.windCellsEstimated, 1);
  assert.equal(data.swellCellsEstimated, 1);
});

test("distingue la terre NOAA persistante d’un trou marin intermittent", () => {
  const echeances = echeancesVides();
  const lats = [43, 43 + noaa.PAS_MER, 43 + 2 * noaa.PAS_MER];
  const lons = [5, 5 + noaa.PAS_MER, 5 + 2 * noaa.PAS_MER];
  const bbox = { latMin: lats[0], latMax: lats[2], lonMin: lons[0], lonMax: lons[2] };
  function ajouterCellule(echeance, lat, lon) {
    const ms = CYCLE.ms + echeance.heure * 3600000;
    echeance.rows.push(
      row("WVHGT", "surface", lat, lon, 1.5, ms),
      row("WVDIR", "surface", lat, lon, 350, ms),
      row("HTSGW", "surface", lat, lon, Math.hypot(1.5, 0.8), ms),
      row("DIRPW", "surface", lat, lon, 30, ms),
      row("SWELL", "1 in sequence", lat, lon, 0.8, ms),
      row("SWDIR", "1 in sequence", lat, lon, 10, ms)
    );
  }
  for (const echeance of echeances) {
    for (const lat of lats) {
      for (const lon of lons) {
        const terrePersistante = lat === lats[0];
        const trouIntermittent = lat === lats[1] && lon === lons[0] && echeance.heure === 0;
        if (!terrePersistante && !trouIntermittent) ajouterCellule(echeance, lat, lon);
      }
    }
  }
  const masque = { estSurTerre: () => false };
  const data = noaa.construireReponses(echeances, "mer", CYCLE, masque, bbox);
  assert.equal(data.lats.length, 3);
  assert.equal(data.lons.length, 3);
  assert.equal(data.reponses.length, 9);
  assert.equal(data.terreNoaa.filter(Boolean).length, 3);
  assert.equal(data.masqueGrille.estSurTerre(lats[0], lons[0], 0), true);
  assert.equal(data.masqueGrille.estSurTerre(lats[1], lons[0], 0), false);
  assert.equal(construireGrilleMer(data.reponses, data.lats, data.lons, data.pas, data.masqueGrille), null);

  ajouterCellule(echeances[0], lats[1], lons[0]);
  const complet = noaa.construireReponses(echeances, "mer", CYCLE, masque, bbox);
  const grille = construireGrilleMer(complet.reponses, complet.lats, complet.lons, complet.pas, complet.masqueGrille);
  assert.ok(grille);
  assert.equal(complet.terreNoaa.filter(Boolean).length, 3);
  assert.ok(grille.land_cells_extrapolated >= 3);
});

test("interpole les échéances de 6 h en horaires avec directions angulaires", () => {
  const grilleVent = {
    nx: 2, ny: 2,
    u: [[3, 3, 3, 3], [9, 9, 9, 9]],
    v: [[4, 4, 4, 4], [8, 8, 8, 8]],
    gusts: [[10, 10, 10, 10], [20, 20, 20, 20]],
  };
  const vent = noaa.interpolerHoraire(grilleVent, { u: false, v: false, gusts: false }, CYCLE, 6);
  assert.equal(vent.times.length, 7);
  assert.deepEqual(vent.u[3], [6, 6, 6, 6]);
  assert.deepEqual(vent.v[3], [6, 6, 6, 6]);
  assert.deepEqual(vent.gusts[3], [15, 15, 15, 15]);

  const grilleMer = {
    nx: 2, ny: 2,
    wind_wave_height: [[1, 1, 1, 1], [3, 3, 3, 3]],
    wind_wave_direction: [[350, 350, 350, 350], [10, 10, 10, 10]],
    wind_wave_period: [[8, null, 10, 12], [12, null, 14, 16]],
  };
  const mer = noaa.interpolerHoraire(grilleMer, {
    wind_wave_height: false,
    wind_wave_direction: true,
    wind_wave_period: false,
  }, CYCLE, 6);
  assert.deepEqual(mer.wind_wave_height[3], [2, 2, 2, 2]);
  assert.deepEqual(mer.wind_wave_direction[3], [0, 0, 0, 0]);
  assert.deepEqual(mer.wind_wave_period[3], [10, null, 12, 14]);
  assert.equal(noaa.interpAngle(0, 350, 0.5), 355);
});

test("ne transforme pas une période absente en zéro", () => {
  assert.equal(noaa.round(null, 1), null);
  assert.equal(noaa.round(undefined, 1), null);
  assert.equal(noaa.round(NaN, 1), null);
  assert.equal(noaa.round(Infinity, 1), null);
  assert.equal(noaa.round(12.25, 1), 12.3);
});

test("accepte un cycle NOAA de 7 h mais le refuse après 12 h", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  const data = {
    updatedAt: new Date(now - 7 * 3600000).toISOString(),
    source: "NOAA NOMADS GFS",
    cycle_debut: new Date(now - 7 * 3600000).toISOString(),
    runId: "run-1",
  };
  assert.equal(estDonneeFraiche(data, now, "run-1"), true);
  assert.equal(estDonneeFraiche({ ...data, cycle_debut: undefined }, now, "run-1"), false);
  assert.equal(estDonneeFraiche(data, now + 6 * 3600000, "run-1"), false);
  assert.equal(estDonneeFraiche({ ...data, source: "Open-Meteo" }, now), false);
  assert.equal(estSourceNoaa("noaa"), true);
  assert.equal(estSourceNoaa("NOAA NOMADS GFS-Wave"), true);
  assert.equal(estSourceNoaa("Open-Meteo"), false);
});

test("valide le cache NOAA avec sa bbox et son cycle", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  const cycle = noaa.cycleDepuisId("2026122100");
  const times = Array.from({ length: 97 }, (_, h) => new Date(cycle.ms + h * 3600000).toISOString().slice(0, 16));
  const serie = () => Array.from({ length: 97 }, () => [1, 1, 1, 1]);
  const data = {
    updatedAt: new Date(now - 7 * 3600000).toISOString(),
    source: "NOAA NOMADS GFS",
    modeleMeteo: "gfs_seamless",
    cycle_id: cycle.id,
    cycle_debut: new Date(cycle.ms).toISOString(),
    cycle_step_h: noaa.FORECAST_STEP_H,
    forecast_hours: noaa.FORECAST_HOURS,
    times,
    nx: 2,
    ny: 2,
    lo1: 0,
    la1: 50,
    dx: 50,
    dy: 50,
    u: serie(),
    v: serie(),
    gusts: serie(),
  };
  const brut = { minLat: 43, maxLat: 43, minLon: 5, maxLon: 5 };
  assert.equal(noaa.cacheNoaaValide(data, brut, now, "vent"), true);
  assert.equal(noaa.cacheNoaaValide({ ...data, cycle_debut: undefined }, brut, now, "vent"), false);
  assert.equal(noaa.cacheNoaaValide({ ...data, forecast_hours: 12 }, brut, now, "vent"), false);
  assert.equal(noaa.cacheNoaaValide(data, brut, now + 6 * 3600000, "vent"), false);
  assert.equal(noaa.cacheNoaaValide({ ...data, source: "Open-Meteo" }, brut, now, "vent"), false);
  assert.equal(noaa.cacheNoaaValide(data, { ...brut, minLon: 100, maxLon: 100 }, now, "vent"), false);
});

test("applique les cellules terre NOAA au masque de routage", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  const times = [now - 3600000, now + 3600000].map((ms) => new Date(ms).toISOString().slice(0, 16));
  const serie = () => [[1, 1, 1, 1], [1, 1, 1, 1]];
  const data = {
    updatedAt: new Date(now).toISOString(),
    source: "NOAA NOMADS GFS-Wave",
    cycle_debut: new Date(now - 3600000).toISOString(),
    times,
    nx: 2,
    ny: 2,
    lo1: 5,
    la1: 43.25,
    dx: 0.25,
    dy: 0.25,
    wind_wave_height: serie(),
    wind_wave_direction: serie(),
    swell_wave_height: serie(),
    swell_wave_direction: serie(),
    noaa_land_cells: [0],
    noaa_land_cells_count: 1,
  };
  const grille = lireGrilleMer(now, data);
  assert.ok(grille);
  const base = { resDeg: 0.05, estSurTerre: (lat, lon) => lat === 1 && lon === 2 };
  const masque = combinerMasqueMer(base, grille);
  assert.equal(masque.estSurTerre(43.25, 5, 0), true);
  assert.equal(masque.estSurTerre(43.25, 5.25, 0), false);
  assert.equal(masque.estSurTerre(43, 5, 0), false);
  assert.equal(masque.estSurTerre(1, 2, 0), true);
  assert.equal(combinerMasqueMer(base, null), base);
  assert.equal(lireGrilleMer(now, { ...data, noaa_land_cells_count: 0 }), null);
});

test("le workflow installe wgrib2 et ne lance que le fournisseur NOAA GFS", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "../.github/workflows/meteo.yml"), "utf8");
  assert.match(workflow, /actions\/cache@v4/);
  assert.match(workflow, /NOAA-EMC\/wgrib2\.git/);
  assert.match(workflow, /BUILD_TESTING=OFF/);
  assert.match(workflow, /cmake --build/);
  assert.doesNotMatch(workflow.split("    steps:")[0], /NOAA_WGRIB2/);
  assert.equal((workflow.match(/NOAA_WGRIB2: \$\{\{ runner\.temp \}\}\/noaa-tools\/bin\/wgrib2/g) || []).length, 2);
  assert.match(workflow, /version="\$\("\$NOAA_WGRIB2" -version/);
  assert.match(workflow, /test "\$version" = "3\.8\.0"/);
  assert.doesNotMatch(workflow, /GITHUB_PATH|NCEPLIBS-g2c|OpenJPEG|wgrib2 -v(?:\s|$)/);
  assert.match(workflow, /node \.github\/scripts\/noaa\.js/);
  assert.match(workflow, /MODELES: gfs_seamless/);
  assert.match(workflow, /METEO_SOURCE: noaa/);
  assert.doesNotMatch(workflow, /node \.github\/scripts\/(meteo|mer|vent)\.js/);
});
