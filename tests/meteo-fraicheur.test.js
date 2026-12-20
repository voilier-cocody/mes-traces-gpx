const test = require("node:test");
const assert = require("node:assert/strict");
const {
  estDonneeFraiche,
  grilleVentValide,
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

test("peut exiger un runId explicite et refuse alors les autres runs", () => {
  assert.equal(estDonneeFraiche(grille, now, "run-1"), true);
  assert.equal(grilleVentValide(grille, now, "run-1"), true);
  assert.equal(grilleVentValide(grille, now, "run-2"), false);
  assert.equal(grilleVentValide({ ...grille, gusts: undefined }, now, "run-1"), false);
});

test("accepte un cache frais sans exiger le même run par défaut", () => {
  const cache = { ...grille, runId: "ancien-run" };
  assert.equal(grilleVentValide(cache, now), true);
  const lue = lireGrilleVent(now, cache);
  assert.ok(lue);
  assert.equal(lue.runId, "ancien-run");
  assert.equal(lue.updatedAt, cache.updatedAt);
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
