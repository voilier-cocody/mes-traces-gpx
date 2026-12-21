const test = require("node:test");
const assert = require("node:assert/strict");
const { fabriquerGpx } = require("../.github/scripts/routage.js");

const point = {
  lat: 43,
  lon: 5,
  t: Date.parse("2026-01-01T00:00:00Z"),
  cap: 10,
  twa: 50,
  tws: 12,
  vitesse: 5,
};

test("écrit le mode moteur explicitement dans le GPX", () => {
  const gpx = fabriquerGpx("Test", [
    { ...point, auMoteur: true },
    { ...point, auMoteur: false },
  ]);

  assert.match(gpx, /<rtx:moteur>1<\/rtx:moteur>/);
  assert.match(gpx, /<rtx:moteur>0<\/rtx:moteur>/);
});

test("reste compatible avec les segments GPX sans mode moteur", () => {
  const gpx = fabriquerGpx("Test", [point]);
  assert.doesNotMatch(gpx, /<rtx:moteur>/);
});

test("écrit explicitement les temps d’attente dans le GPX", () => {
  const gpx = fabriquerGpx("Test", [
    { ...point, vitesse: 0, auMoteur: false, attente: true },
    { ...point, auMoteur: false, attente: false },
  ]);

  assert.equal(gpx.match(/<rtx:attente>1<\/rtx:attente>/g).length, 1);
  assert.match(gpx, /<rtx:vitesse_nd>0<\/rtx:vitesse_nd>/);
});
