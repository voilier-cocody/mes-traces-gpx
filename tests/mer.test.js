const test = require("node:test");
const assert = require("node:assert/strict");
const {
  bboxDepuisPoints,
  arrondirBbox,
  construireGrilleMer,
  cacheMerValide,
  getGrilleMultiPoints,
  getJson,
  calculerDelaiRetryMarin,
  doitReplierResolution,
} = require("../.github/scripts/mer.js");
const {
  grilleMerValide,
  lireGrilleMer,
  previsionsAuPoint,
  dangersSurRoute,
  fichierMerPourSource,
  hauteurMerEffective,
} = require("../.github/scripts/routage.js");

const NOW = Date.parse("2026-01-01T01:00:00Z");
const TIMES = ["2026-01-01T00:00", "2026-01-01T01:00", "2026-01-01T02:00"];

function reponse(latitude, longitude, base) {
  return {
    latitude,
    longitude,
    hourly: {
      time: ["2026-01-01T00:00", "2026-01-01T01:00"],
      wind_wave_height: [base, base + 1],
      wind_wave_direction: [350, 10],
      swell_wave_height: [base / 10, base / 10],
      swell_wave_direction: [0, 0],
    },
  };
}

function reponseTotale(latitude, longitude, base, periode = 8) {
  return {
    latitude,
    longitude,
    hourly: {
      time: ["2026-01-01T00:00", "2026-01-01T01:00"],
      wave_height: [base, base + 1],
      wave_direction: [350, 10],
      wave_period: [periode, periode + 1],
    },
  };
}

function reponseNulle(latitude, longitude) {
  const r = reponse(latitude, longitude, 0);
  for (const v of ["wind_wave_height", "wind_wave_direction", "swell_wave_height", "swell_wave_direction"]) {
    r.hourly[v] = [null, null];
  }
  return r;
}

function avecPeriodes(reponse, periodeVagues = 8, periodeHoule = 12) {
  reponse.hourly.wind_wave_period = [periodeVagues, periodeVagues + 1];
  reponse.hourly.swell_wave_period = [periodeHoule, periodeHoule + 1];
  return reponse;
}

function grilleMerData() {
  return {
    updatedAt: new Date(NOW).toISOString(),
    runId: "run-1",
    times: TIMES,
    nx: 2,
    ny: 2,
    lo1: 5,
    la1: 44,
    dx: 1,
    dy: 1,
    wind_wave_height: [
      [4, 3, 2, 1],
      [6, 5, 4, 3],
      [8, 7, 6, 5],
    ],
    wind_wave_direction: [
      [350, 350, 350, 350],
      [10, 10, 10, 10],
      [30, 30, 30, 30],
    ],
    swell_wave_height: [
      [1, 1, 1, 1],
      [1, 1, 1, 1],
      [1, 1, 1, 1],
    ],
    swell_wave_direction: [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
  };
}

function grilleMerTotaleData() {
  const data = {
    ...grilleMerData(),
    mode_mer: "total",
    wave_height: TIMES.map((_, h) => [4 + 2 * h, 3 + 2 * h, 2 + 2 * h, 1 + 2 * h]),
    wave_direction: TIMES.map((_, h) => [350 + h * 20, 350 + h * 20, 350 + h * 20, 350 + h * 20]),
    wave_period: TIMES.map((_, h) => [8 + h, 8 + h, 8 + h, 8 + h]),
  };
  for (const v of ["wind_wave_height", "wind_wave_direction", "swell_wave_height", "swell_wave_direction"]) {
    delete data[v];
  }
  return data;
}

function makePrev(data) {
  return {
    times: TIMES,
    forecast: {
      wind_speed_10m: [[10, 10, 10], [10, 10, 10]],
      wind_direction_10m: [[0, 0, 0], [0, 0, 0]],
      wind_gusts_10m: [[15, 15, 15], [15, 15, 15]],
    },
    grilleMer: lireGrilleMer(NOW, data, "run-1"),
  };
}

test("construit une grille marine avec la même orientation que la grille de vent", () => {
  const grille = construireGrilleMer([
    reponse(43, 5, 1),
    reponse(43, 6, 2),
    reponse(44, 5, 3),
    reponse(44, 6, 4),
  ], [43, 44], [5, 6], 1);

  assert.ok(grille);
  assert.equal(grille.nx, 2);
  assert.equal(grille.ny, 2);
  assert.equal(grille.lo1, 5);
  assert.equal(grille.la1, 44);
  assert.deepEqual(grille.wind_wave_height[0], [3, 4, 1, 2]);
  assert.deepEqual(grille.wind_wave_height[1], [4, 5, 2, 3]);
});

test("construit une grille ECMWF en vague totale avec une période optionnelle", () => {
  const reponses = [
    reponseTotale(43, 5, 1),
    reponseTotale(43, 6, 2),
    reponseTotale(44, 5, 3),
    reponseTotale(44, 6, 4),
  ];
  const grille = construireGrilleMer(reponses, [43, 44], [5, 6], 1, null, "total");
  assert.ok(grille);
  assert.equal(grille.mode_mer, "total");
  assert.deepEqual(grille.wave_height[0], [3, 4, 1, 2]);
  assert.deepEqual(grille.wave_period[0], [8, 8, 8, 8]);
  assert.equal(grille.wind_wave_height, undefined);
  assert.equal(grille.swell_wave_height, undefined);

  for (const r of reponses) delete r.hourly.wave_period;
  const sansPeriode = construireGrilleMer(reponses, [43, 44], [5, 6], 1, null, "total");
  assert.ok(sansPeriode);
  assert.equal(sansPeriode.wave_period, undefined);

  delete reponses[0].hourly.wave_height;
  assert.equal(construireGrilleMer(reponses, [43, 44], [5, 6], 1, null, "total"), null);
});

test("utilise les coordonnées demandées pour extrapoler les nulls terrestres snappés", () => {
  function reponsesSnappees() {
    const terre = Object.assign(reponseTotale(43.1, 5.1, 0), {
      requestedLatitude: 43,
      requestedLongitude: 5,
    });
    terre.hourly.wave_height = [null, null];
    terre.hourly.wave_direction = [null, null];
    terre.hourly.wave_period = [null, null];
    return [
      terre,
      reponseTotale(43, 6, 2),
      reponseTotale(44, 5, 3),
      reponseTotale(44, 6, 4),
    ];
  }

  const appelsMasque = [];
  const masqueTerreDemandee = {
    estSurTerre: (lat, lon) => {
      appelsMasque.push([lat, lon]);
      return lat === 43 && lon === 5;
    },
  };
  const grille = construireGrilleMer(reponsesSnappees(), [43, 44], [5, 6], 1, masqueTerreDemandee, "total");
  assert.ok(grille);
  assert.deepEqual(appelsMasque[0], [43, 5]);
  assert.equal(grille.land_cells_extrapolated, 1);
  assert.ok(Number.isFinite(grille.wave_height[0][2]));
  assert.ok(Number.isFinite(grille.wave_direction[0][2]));

  const masqueTerreSnappee = { estSurTerre: (lat, lon) => lat === 43.1 && lon === 5.1 };
  assert.equal(construireGrilleMer(reponsesSnappees(), [43, 44], [5, 6], 1, masqueTerreSnappee, "total"), null);
});

test("extrapole uniquement les nulls persistants côtiers confirmés en mode total", () => {
  function fabriquerReponses() {
    const reponses = [];
    for (const lat of [41.75, 42, 42.25]) {
      for (const lon of [9.25, 9.5, 9.75]) {
        const r = reponseTotale(lat, lon, 1);
        r.requestedLatitude = lat;
        r.requestedLongitude = lon;
        reponses.push(r);
      }
    }
    for (const index of [3, 4, 7]) {
      for (const v of ["wave_height", "wave_direction", "wave_period"]) {
        reponses[index].hourly[v] = [null, null];
      }
    }
    reponses[3].latitude = 42;
    reponses[3].longitude = 9.5;
    reponses[7].latitude = 42;
    reponses[7].longitude = 9.5;
    return reponses;
  }
  const lats = [41.75, 42, 42.25];
  const lons = [9.25, 9.5, 9.75];
  const masque = {
    estSurTerre: (lat, lon) => (lat === 42 && lon === 9.25) || (lat === 42.25 && lon === 9.5),
  };

  const grille = construireGrilleMer(fabriquerReponses(), lats, lons, 0.25, masque, "total");
  assert.ok(grille);
  assert.ok(Number.isFinite(grille.wave_height[0][4]));
  assert.ok(Number.isFinite(grille.wave_direction[0][4]));
  assert.equal(grille.coastal_cells_extrapolated, 1);
  assert.deepEqual(grille.coastal_cells, [4]);

  const intermittentes = fabriquerReponses();
  intermittentes[4].hourly.wave_height = [null, 1];
  intermittentes[4].hourly.wave_direction = [10, 10];
  intermittentes[4].hourly.wave_period = [8, 8];
  assert.equal(construireGrilleMer(intermittentes, lats, lons, 0.25, masque, "total"), null);

  const absentes = fabriquerReponses().filter((_, index) => index !== 4);
  assert.equal(construireGrilleMer(absentes, lats, lons, 0.25, masque, "total"), null);
});

test("diagnostique la variable, l’horaire et la cellule d’une valeur non finie", () => {
  const reponses = [
    reponseTotale(43, 5, 1),
    reponseTotale(43, 6, 2),
    reponseTotale(44, 5, 3),
    reponseTotale(44, 6, 4),
  ];
  reponses[0].hourly.wave_direction = [null, 10];
  const diagnostics = {};
  const grille = construireGrilleMer(
    reponses, [43, 44], [5, 6], 1, { estSurTerre: () => false }, "total", diagnostics
  );

  assert.equal(grille, null);
  assert.equal(diagnostics.raison, "valeur core non finie");
  assert.equal(diagnostics.variable, "wave_direction");
  assert.equal(diagnostics.indexHoraire, 0);
  assert.equal(diagnostics.heure, "2026-01-01T00:00");
  assert.equal(diagnostics.indexCellule, 2);
  assert.equal(diagnostics.latitude, 43);
  assert.equal(diagnostics.longitude, 5);
});

test("diagnostique les réponses ignorées lorsque leurs horaires diffèrent", () => {
  const reponses = [
    reponseTotale(43, 5, 1),
    reponseTotale(43, 6, 2),
    reponseTotale(44, 5, 3),
    reponseTotale(44, 6, 4),
  ];
  reponses[1].hourly.time = ["2026-01-01T00:00", "2026-01-01T02:00"];
  const diagnostics = {};
  const grille = construireGrilleMer(reponses, [43, 44], [5, 6], 1, null, "total", diagnostics);

  assert.equal(grille, null);
  assert.equal(diagnostics.raison, "valeur core non finie");
  assert.equal(diagnostics.latitude, 43);
  assert.equal(diagnostics.longitude, 6);
  assert.equal(diagnostics.reponsesIgnorees.length, 1);
  assert.equal(diagnostics.reponsesIgnorees[0].index, 1);
  assert.equal(diagnostics.reponsesIgnorees[0].motif, "horaires différents");
});

test("conserve les périodes optionnelles même lorsqu’elles sont partielles", () => {
  const reponses = [
    avecPeriodes(reponse(43, 5, 1)),
    avecPeriodes(reponse(43, 6, 2)),
    avecPeriodes(reponse(44, 5, 3)),
    avecPeriodes(reponse(44, 6, 4)),
  ];
  const complete = construireGrilleMer(reponses, [43, 44], [5, 6], 1);
  assert.ok(complete);
  assert.deepEqual(complete.wind_wave_period[0], [8, 8, 8, 8]);
  assert.deepEqual(complete.swell_wave_period[0], [12, 12, 12, 12]);

  const incompletes = [
    avecPeriodes(reponse(43, 5, 1)),
    avecPeriodes(reponse(43, 6, 2)),
    avecPeriodes(reponse(44, 5, 3)),
    avecPeriodes(reponse(44, 6, 4)),
  ];
  delete incompletes[0].hourly.swell_wave_period;
  const partielle = construireGrilleMer(incompletes, [43, 44], [5, 6], 1);
  assert.ok(partielle);
  assert.deepEqual(partielle.wind_wave_period[0], [8, 8, 8, 8]);
  assert.equal(partielle.swell_wave_period[0][0], 12);
  assert.equal(partielle.swell_wave_period[0][1], 12);
  assert.ok(Number.isNaN(partielle.swell_wave_period[0][2]));
  assert.equal(partielle.swell_wave_period[0][3], 12);

  const absentes = incompletes.map((r) => {
    r.hourly.swell_wave_period = [null, null];
    return r;
  });
  const sansPeriodes = construireGrilleMer(absentes, [43, 44], [5, 6], 1);
  assert.ok(sansPeriodes);
  assert.equal(sansPeriodes.swell_wave_period, undefined);
});

test("mappe les réponses snappées selon leurs coordonnées demandées", () => {
  const grille = construireGrilleMer([
    Object.assign(reponse(43.1, 5.1, 1), { requestedLatitude: 43, requestedLongitude: 5 }),
    Object.assign(reponse(43.1, 5.1, 2), { requestedLatitude: 43, requestedLongitude: 6 }),
    Object.assign(reponse(44.1, 5.1, 3), { requestedLatitude: 44, requestedLongitude: 5 }),
    Object.assign(reponse(44.1, 5.1, 4), { requestedLatitude: 44, requestedLongitude: 6 }),
  ], [43, 44], [5, 6], 1);

  assert.ok(grille);
  assert.deepEqual(grille.wind_wave_height[0], [3, 4, 1, 2]);
});

test("associe chaque réponse à sa coordonnée demandée", async (t) => {
  const fetchOriginal = global.fetch;
  const urls = [];
  t.after(() => { global.fetch = fetchOriginal; });
  global.fetch = async (url) => {
    urls.push(url);
    const parametres = new URL(url).searchParams;
    const lat = Number(parametres.get("latitude").split(",")[0]);
    const lons = parametres.get("longitude").split(",").map(Number);
    return {
      ok: true,
      status: 200,
      json: async () => lons.map((lon) => reponse(lat, lon, 1)),
    };
  };

  const reponses = await getGrilleMultiPoints([43, 44], [5, 6]);
  assert.deepEqual(reponses.map((r) => [r.requestedLatitude, r.requestedLongitude]), [
    [43, 5],
    [43, 6],
    [44, 5],
    [44, 6],
  ]);
  assert.match(urls[0], /wind_wave_period/);
  assert.match(urls[0], /swell_wave_period/);
});

test("sélectionne ECMWF WAM et le fichier marine dédié sans changer le chemin NOAA", async (t) => {
  assert.match(fichierMerPourSource("open-meteo", "ecmwf_ifs025"), /mer-ecmwf_ifs025\.json$/);
  assert.match(fichierMerPourSource("noaa", "gfs_seamless"), /mer\.json$/);
  assert.match(fichierMerPourSource("", "gfs_seamless"), /mer\.json$/);

  const fetchOriginal = global.fetch;
  const ancienModele = process.env.MODELE_MARIN;
  const ancienModeMer = process.env.MODE_MER;
  t.after(() => {
    global.fetch = fetchOriginal;
    if (ancienModele === undefined) delete process.env.MODELE_MARIN;
    else process.env.MODELE_MARIN = ancienModele;
    if (ancienModeMer === undefined) delete process.env.MODE_MER;
    else process.env.MODE_MER = ancienModeMer;
  });
  process.env.MODELE_MARIN = "ecmwf_wam025";
  process.env.MODE_MER = "total";
  let urlAppelee;
  global.fetch = async (url) => {
    urlAppelee = url;
    return { ok: true, status: 200, json: async () => [{}, {}] };
  };
  await getGrilleMultiPoints([43], [5, 6]);
  const url = new URL(urlAppelee);
  assert.equal(url.searchParams.get("models"), "ecmwf_wam025");
  assert.equal(url.searchParams.get("hourly"), "wave_height,wave_direction,wave_period");
  assert.doesNotMatch(urlAppelee, /wind_wave|swell_wave/);
});

test("respecte Retry-After lors d’un 429 marine simulé", async (t) => {
  assert.equal(calculerDelaiRetryMarin("2", 1), 2000);
  assert.equal(calculerDelaiRetryMarin(null, 2), 20000);

  const fetchOriginal = global.fetch;
  const setTimeoutOriginal = global.setTimeout;
  t.after(() => {
    global.fetch = fetchOriginal;
    global.setTimeout = setTimeoutOriginal;
  });
  const delais = [];
  let appels = 0;
  global.setTimeout = (fn, ms) => {
    delais.push(ms);
    fn();
    return null;
  };
  global.fetch = async () => {
    appels++;
    if (appels === 1) {
      return { ok: false, status: 429, headers: { get: () => "2" } };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  assert.deepEqual(await getJson("https://example.test/marine"), { ok: true });
  assert.equal(appels, 2);
  assert.deepEqual(delais, [2000]);
});

test("replie la résolution sur un 429 ou une grille incomplète, pas sur un 400", () => {
  assert.equal(doitReplierResolution(new Error("Erreur API (429)")), true);
  assert.equal(doitReplierResolution(new Error("Réponse marine incomplète ou incohérente")), true);
  assert.equal(doitReplierResolution(new Error("Erreur API (400) : paramètre invalide")), false);
});

test("refuse un nombre de réponses marines incohérent", async (t) => {
  const fetchOriginal = global.fetch;
  t.after(() => { global.fetch = fetchOriginal; });
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => reponse(43, 5, 1),
  });

  await assert.rejects(() => getGrilleMultiPoints([43], [5, 6]), /1 points reçus pour 2 demandés/);
});

test("refuse une grille marine incomplète", () => {
  const reponses = [
    reponse(43, 5, 1),
    reponse(43, 6, 2),
    reponse(44, 5, 3),
    reponse(44, 6, 4),
  ];
  delete reponses[0].hourly.swell_wave_height;
  assert.equal(construireGrilleMer(reponses, [43, 44], [5, 6], 1), null);
});

test("extrapole les nulls explicitement terrestres au plus proche voisin", () => {
  const grille = construireGrilleMer([
    reponseNulle(43, 5),
    reponse(43, 6, 2),
    reponse(44, 5, 3),
    reponse(44, 6, 4),
  ], [43, 44], [5, 6], 1, {
    estSurTerre: (lat, lon) => lat === 43 && lon === 5,
  });

  assert.ok(grille);
  assert.equal(grille.land_cells_extrapolated, 1);
  assert.ok(Number.isFinite(grille.wind_wave_height[0][2]));
  assert.notEqual(grille.wind_wave_height[0][2], 0);
  assert.ok(grille.wind_wave_direction.every((ligne) => ligne.every(Number.isFinite)));
});

test("refuse un null marin au lieu de l’extrapoler", () => {
  const grille = construireGrilleMer([
    reponseNulle(43, 5),
    reponse(43, 6, 2),
    reponse(44, 5, 3),
    reponse(44, 6, 4),
  ], [43, 44], [5, 6], 1, { estSurTerre: () => false });

  assert.equal(grille, null);
});

test("ne masque pas une réponse absente sur une cellule terre", () => {
  const grille = construireGrilleMer([
    reponse(43, 6, 2),
    reponse(44, 5, 3),
    reponse(44, 6, 4),
  ], [43, 44], [5, 6], 1, {
    estSurTerre: (lat, lon) => lat === 43 && lon === 5,
  });

  assert.equal(grille, null);
});

test("couvre toute la zone A* avec sa marge de deux degrés", () => {
  const bbox = bboxDepuisPoints(
    { latitude: 43.4, longitude: 5.03 },
    { latitude: 42.526, longitude: 3.088 }
  );
  const arrondie = arrondirBbox(bbox, 0.25);
  assert.ok(arrondie.latMin <= bbox.minLat - 2);
  assert.ok(arrondie.latMax >= bbox.maxLat + 2);
  assert.ok(arrondie.lonMin <= bbox.minLon - 2);
  assert.ok(arrondie.lonMax >= bbox.maxLon + 2);
});

test("valide la fraîcheur, le run et l’intégralité de la grille marine", () => {
  const data = grilleMerData();
  assert.equal(grilleMerValide(data, NOW, "run-1"), true);
  assert.equal(grilleMerValide(data, NOW, "run-2"), false);
  assert.equal(grilleMerValide({
    ...data,
    updatedAt: new Date(NOW - 7 * 3600000).toISOString(),
  }, NOW, "run-1"), false);
  assert.equal(grilleMerValide({
    ...data,
    swell_wave_height: data.swell_wave_height.slice(1),
  }, NOW, "run-1"), false);
  assert.equal(lireGrilleMer(NOW, { ...data, runId: "run-2" }, "run-1"), null);
});

test("accepte un cache marin frais couvrant la zone et refuse son expiration", () => {
  const data = {
    ...grilleMerData(),
    updatedAt: new Date(NOW - 2 * 3600000).toISOString(),
    runId: "ancien-run",
    lo1: 3,
    la1: 45,
    dx: 4,
    dy: 4,
  };
  const brut = { minLat: 43, maxLat: 43, minLon: 5, maxLon: 5 };

  assert.equal(cacheMerValide(data, brut, NOW), true);
  const lue = lireGrilleMer(NOW, data);
  assert.ok(lue);
  assert.equal(lue.runId, "ancien-run");
  assert.equal(cacheMerValide(data, { ...brut, minLon: 8, maxLon: 8 }, NOW), false);
  assert.equal(cacheMerValide({
    ...data,
    updatedAt: new Date(NOW - 7 * 3600000).toISOString(),
  }, brut, NOW), false);
});

test("valide et interpole la vague totale sans inventer de partition de houle", () => {
  const data = grilleMerTotaleData();
  assert.equal(grilleMerValide(data, NOW, "run-1"), true);
  assert.equal(grilleMerValide({ ...data, mode_mer: "inconnu" }, NOW, "run-1"), false);
  assert.equal(grilleMerValide({ ...data, wave_height: data.wave_height.slice(1) }, NOW, "run-1"), false);
  const cacheEtendu = { ...data, lo1: 3, la1: 45, dx: 4, dy: 4 };
  const zone = { minLat: 43, maxLat: 43, minLon: 5, maxLon: 5 };
  assert.equal(cacheMerValide(cacheEtendu, zone, NOW, "total"), true);
  assert.equal(cacheMerValide(cacheEtendu, zone, NOW, "partitions"), false);

  const instant = Date.parse("2026-01-01T00:30:00Z");
  const grille = lireGrilleMer(NOW, data, "run-1");
  assert.ok(grille);
  assert.equal(grille.modeMer, "total");
  const mer = grille.merAuTemps(43.5, 5.5, instant);
  assert.equal(mer.wave, 3.5);
  assert.equal(mer.waveDir, 0);
  assert.equal(mer.wavePeriod, 8.5);
  assert.equal(mer.swell, null);
  assert.equal(mer.swellDir, null);
  assert.equal(mer.swellPeriod, null);
  assert.equal(mer.modeMer, "total");

  const prevision = previsionsAuPoint(makePrev(data), 2, 50, 0, instant, 43.5, 5.5);
  assert.equal(prevision.wave, 3.5);
  assert.equal(prevision.wavePeriod, 8.5);
  assert.equal(prevision.swell, null);
  assert.equal(prevision.modeMer, "total");
  assert.equal(hauteurMerEffective(prevision), 3.5);
  assert.equal(hauteurMerEffective({ modeMer: "partitions", wave: 1, swell: 2 }), 2);
});

test("interpole les vagues dans l’espace et le temps et les directions angulairement", () => {
  const grille = lireGrilleMer(NOW, grilleMerData(), "run-1");
  assert.ok(grille);
  const mer = grille.merAuTemps(43.5, 5.5, Date.parse("2026-01-01T00:30:00Z"));
  assert.equal(mer.wave, 3.5);
  assert.equal(mer.waveDir, 0);
  assert.equal(mer.swell, 1);
  assert.equal(grille.couvre(43, 5), true);
  assert.equal(grille.couvre(42.9, 5), false);
  assert.throws(() => grille.merAuTemps(42.9, 5, Date.parse("2026-01-01T00:30:00Z")), /hors de la grille marine/);
});

test("interpole les périodes et les propage aux prévisions", () => {
  const data = {
    ...grilleMerData(),
    wind_wave_period: TIMES.map((_, h) => [8 + h, 8 + h, 8 + h, 8 + h]),
    swell_wave_period: TIMES.map((_, h) => [12 + h, 12 + h, 12 + h, 12 + h]),
  };
  const instant = Date.parse("2026-01-01T00:30:00Z");
  const grille = lireGrilleMer(NOW, data, "run-1");
  const mer = grille.merAuTemps(43.5, 5.5, instant);
  assert.equal(mer.wavePeriod, 8.5);
  assert.equal(mer.swellPeriod, 12.5);

  const prevision = previsionsAuPoint(makePrev(data), 2, 50, 0, instant, 43.5, 5.5);
  assert.equal(prevision.wavePeriod, 8.5);
  assert.equal(prevision.swellPeriod, 12.5);

  const ancien = lireGrilleMer(NOW, grilleMerData(), "run-1").merAuTemps(43.5, 5.5, instant);
  assert.equal(ancien.wavePeriod, null);
  assert.equal(ancien.swellPeriod, null);

  const cacheIncomplet = lireGrilleMer(NOW, {
    ...grilleMerData(),
    wind_wave_period: [[8, 8, 8, 8]],
    swell_wave_period: TIMES.map(() => [12, 12, null, 12]),
  }, "run-1");
  assert.ok(cacheIncomplet);
  const sansPeriodes = cacheIncomplet.merAuTemps(43.5, 5.5, instant);
  assert.equal(sansPeriodes.wave, 3.5);
  assert.equal(sansPeriodes.wavePeriod, null);
  assert.equal(sansPeriodes.swellPeriod, null);
  assert.equal(cacheIncomplet.merAuTemps(44, 5, instant).swellPeriod, 12);
});

test("utilise les coordonnées réelles plutôt que la distance sur la ligne directe", () => {
  const prev = makePrev(grilleMerData());
  const t = Date.parse("2026-01-01T00:30:00Z");
  const a = previsionsAuPoint(prev, 2, 50, 0, t, 43.5, 5.5);
  const b = previsionsAuPoint(prev, 2, 50, 500, t, 43.5, 5.5);
  const c = previsionsAuPoint(prev, 2, 50, 0, t, 43, 5);

  assert.equal(a.wave, 3.5);
  assert.equal(b.wave, a.wave);
  assert.equal(c.wave, 3);
  assert.notEqual(c.wave, a.wave);
});

test("détecte un danger marin à la position réelle d’un contournement", () => {
  const data = grilleMerData();
  data.wind_wave_height = TIMES.map(() => [0, 0, 0, 4]);
  data.swell_wave_height = TIMES.map(() => [0, 0, 0, 0]);
  const prev = makePrev(data);
  const dangers = dangersSurRoute(prev, 2, 50, [{
    t: Date.parse("2026-01-01T00:30:00Z"),
    s: 0,
    lat: 43,
    lon: 6,
  }], Date.parse("2026-01-01T02:00:00Z"));

  assert.equal(dangers.length, 1);
  assert.equal(dangers[0].code, "vagues");
  assert.equal(dangers[0].max, 4);
  assert.equal(dangers[0].latitude, 43);
  assert.equal(dangers[0].longitude, 6);
  assert.equal(dangers[0].distance_mn, 0);
});

test("applique le seuil de 2 m à la vague totale sans créer un danger de houle", () => {
  const data = grilleMerTotaleData();
  data.wave_height = TIMES.map(() => [0, 0, 0, 2]);
  const dangers = dangersSurRoute(makePrev(data), 2, 50, [{
    t: Date.parse("2026-01-01T00:30:00Z"),
    s: 0,
    lat: 43,
    lon: 6,
  }], Date.parse("2026-01-01T02:00:00Z"));

  assert.equal(dangers.length, 1);
  assert.equal(dangers[0].code, "vagues");
  assert.equal(dangers[0].max, 2);
});
