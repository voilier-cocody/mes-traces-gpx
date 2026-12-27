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

test("écrit les périodes de vagues et de houle sans les rendre obligatoires", () => {
  const avecPeriodes = fabriquerGpx("Test", [{
    ...point,
    wave: 1.2,
    waveDir: 350,
    wavePeriod: 8.25,
    swell: 0.8,
    swellDir: 10,
    swellPeriod: 12.34,
  }]);
  assert.match(avecPeriodes, /<rtx:periode_vagues_s>8.3<\/rtx:periode_vagues_s>/);
  assert.match(avecPeriodes, /<rtx:periode_houle_s>12.3<\/rtx:periode_houle_s>/);

  const sansPeriodes = fabriquerGpx("Test", [point]);
  assert.doesNotMatch(sansPeriodes, /periode_vagues_s|periode_houle_s/);
});

test("écrit la vague totale sans fabriquer de houle dans le GPX", () => {
  const gpx = fabriquerGpx("Test", [{
    ...point,
    modeMer: "total",
    wave: 1.2,
    waveDir: 180,
    wavePeriod: 8.3,
    swell: null,
    swellDir: null,
    swellPeriod: null,
  }]);

  assert.match(gpx, /<rtx:mode_mer>total<\/rtx:mode_mer>/);
  assert.match(gpx, /<rtx:vagues_m>1.2<\/rtx:vagues_m>/);
  assert.match(gpx, /<rtx:dir_vagues_deg>180<\/rtx:dir_vagues_deg>/);
  assert.match(gpx, /<rtx:periode_vagues_s>8.3<\/rtx:periode_vagues_s>/);
  assert.doesNotMatch(gpx, /houle_m|dir_houle_deg|periode_houle_s/);

  const ancien = fabriquerGpx("Test", [{ ...point, wave: 1.2, swell: 0.8 }]);
  assert.doesNotMatch(ancien, /mode_mer/);
});

test("écrit explicitement les temps d’attente dans le GPX", () => {
  const gpx = fabriquerGpx("Test", [
    { ...point, vitesse: 0, auMoteur: false, attente: true },
    { ...point, auMoteur: false, attente: false },
  ]);

  assert.equal(gpx.match(/<rtx:attente>1<\/rtx:attente>/g).length, 1);
  assert.match(gpx, /<rtx:vitesse_nd>0<\/rtx:vitesse_nd>/);
});
