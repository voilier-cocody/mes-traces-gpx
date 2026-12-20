const test = require("node:test");
const assert = require("node:assert/strict");
const {
  bboxDepuisPoints,
  arrondirBbox,
  construireGrilleMer,
} = require("../.github/scripts/mer.js");
const {
  grilleMerValide,
  lireGrilleMer,
  previsionsAuPoint,
  dangersSurRoute,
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
