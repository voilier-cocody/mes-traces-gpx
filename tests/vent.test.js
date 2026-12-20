const test = require("node:test");
const assert = require("node:assert/strict");
const { construireGrille, cacheVentValide, MODELE } = require("../.github/scripts/vent.js");

function reponse(latitude, longitude, gust) {
  return {
    latitude,
    longitude,
    hourly: {
      time: ["2026-01-01T00:00", "2026-01-01T01:00"],
      wind_speed_10m: [10, 10],
      wind_direction_10m: [0, 0],
      wind_gusts_10m: [gust, gust + 1],
    },
  };
}

const reponses = [
  reponse(43, 5, 15),
  reponse(43, 6, 25),
  reponse(44, 5, 35),
  reponse(44, 6, 45),
];

test("conserve les rafales Open-Meteo dans la grille", () => {
  const grille = construireGrille(reponses, [43, 44], [5, 6], 1);
  assert.ok(grille);
  assert.equal(grille.gusts.length, 2);
  assert.deepEqual(grille.gusts.flat().sort((a, b) => a - b), [15, 16, 25, 26, 35, 36, 45, 46]);
});

test("refuse une grille sans rafales réelles", () => {
  const sansRafales = reponses.map((r) => {
    const copie = JSON.parse(JSON.stringify(r));
    delete copie.hourly.wind_gusts_10m;
    return copie;
  });
  assert.equal(construireGrille(sansRafales, [43, 44], [5, 6], 1), null);
});

test("accepte un cache vent frais couvrant la zone et refuse les autres cas", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  const data = {
    updatedAt: new Date(now - 2 * 3600000).toISOString(),
    runId: "ancien-run",
    modeleMeteo: MODELE,
    times: ["2026-01-01T00:00", "2026-01-02T00:00"],
    nx: 2,
    ny: 2,
    lo1: 3,
    la1: 45,
    dx: 4,
    dy: 4,
    u: [[1, 1, 1, 1], [1, 1, 1, 1]],
    v: [[1, 1, 1, 1], [1, 1, 1, 1]],
    gusts: [[1, 1, 1, 1], [1, 1, 1, 1]],
  };
  const brut = { minLat: 43, maxLat: 43, minLon: 5, maxLon: 5 };

  assert.equal(cacheVentValide(data, brut, now), true);
  assert.equal(cacheVentValide({ ...data, modeleMeteo: "autre" }, brut, now), false);
  assert.equal(cacheVentValide(data, { ...brut, minLon: 8, maxLon: 8 }, now), false);
  assert.equal(cacheVentValide({
    ...data,
    updatedAt: new Date(now - 7 * 3600000).toISOString(),
  }, brut, now), false);
});
