const test = require("node:test");
const assert = require("node:assert/strict");
const {
  estDonneeFraiche,
  grilleVentValide,
  merValide,
  lireGrilleVent,
} = require("../.github/scripts/routage.js");

const now = Date.parse("2026-01-01T12:00:00Z");
const times = ["2026-01-01T00:00", "2026-01-01T01:00", "2026-01-01T23:00"];
const grille = {
  updatedAt: new Date(now).toISOString(),
  runId: "run-1",
  times,
  nx: 2,
  ny: 2,
  lo1: 5,
  la1: 44,
  dx: 1,
  dy: 1,
  u: [[3, 3, 3, 3], [3, 3, 3, 3], [3, 3, 3, 3]],
  v: [[4, 4, 4, 4], [4, 4, 4, 4], [4, 4, 4, 4]],
  gusts: [[10, 20, 30, 40], [15, 25, 35, 45], [20, 30, 40, 50]],
};

test("accepte une grille fraîche du même run et refuse les autres runs", () => {
  assert.equal(estDonneeFraiche(grille, now, "run-1"), true);
  assert.equal(grilleVentValide(grille, now, "run-1"), true);
  assert.equal(grilleVentValide(grille, now, "run-2"), false);
  assert.equal(grilleVentValide({ ...grille, gusts: undefined }, now, "run-1"), false);
});

test("refuse une grille trop ancienne ou qui ne couvre pas l’instant courant", () => {
  const ancienne = { ...grille, updatedAt: new Date(now - 7 * 3600000).toISOString() };
  assert.equal(grilleVentValide(ancienne, now, "run-1"), false);
  const horsPeriode = { ...grille, times: ["2025-12-30T00:00", "2025-12-30T23:00"] };
  assert.equal(grilleVentValide(horsPeriode, now, "run-1"), false);
});

test("interpole les rafales réelles dans le temps et l’espace", () => {
  const lue = lireGrilleVent(now, grille, "run-1");
  assert.ok(lue);
  const vent = lue.ventAuTemps(43.5, 5.5, Date.parse("2026-01-01T00:30:00Z"));
  assert.equal(vent.tws, 5);
  assert.equal(vent.gusts, 27.5);
  assert.notEqual(vent.gusts, vent.tws * 1.4);
  assert.equal(lireGrilleVent(now, { ...grille, runId: "run-2" }, "run-1"), null);
});

test("valide la fraîcheur et la route des données marines", () => {
  const points = [{ latitude: 43, longitude: 5 }, { latitude: 44, longitude: 6 }];
  const mer = {
    updatedAt: new Date(now).toISOString(),
    runId: "run-1",
    times,
    points,
    wind_wave_height: [[1, 1, 1], [1, 1, 1]],
    wind_wave_direction: [[0, 0, 0], [0, 0, 0]],
    swell_wave_height: [[1, 1, 1], [1, 1, 1]],
    swell_wave_direction: [[0, 0, 0], [0, 0, 0]],
  };
  assert.equal(merValide(mer, points, now, "run-1"), true);
  assert.equal(merValide(mer, points, now, "run-2"), false);
  assert.equal(merValide(mer, [{ latitude: 40, longitude: 5 }, points[1]], now, "run-1"), false);
});
