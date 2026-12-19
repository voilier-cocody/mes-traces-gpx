const test = require("node:test");
const assert = require("node:assert/strict");
const {
  horizonPrevision,
  estDansHorizon,
  previsionsAuPoint,
  previsionAuWaypoint,
  simulerRoute,
  fabriquerGpx,
  positionEstPerimee,
  POSITION_MAX_AGE_MIN,
} = require("../.github/scripts/routage.js");

const start = Date.parse("2026-01-01T00:00:00Z");
const end = Date.parse("2026-01-01T02:00:00Z");
const times = ["2026-01-01T00:00", "2026-01-01T01:00", "2026-01-01T02:00"];

function makePrev() {
  return {
    times,
    forecast: {
      wind_speed_10m: [[10, 10, 10], [10, 10, 10]],
      wind_direction_10m: [[0, 0, 0], [0, 0, 0]],
      wind_gusts_10m: [[15, 15, 15], [15, 15, 15]],
    },
    marine: {
      wind_wave_height: [[1, 1, 1], [1, 1, 1]],
      wind_wave_direction: [[0, 0, 0], [0, 0, 0]],
      swell_wave_height: [[1, 1, 1], [1, 1, 1]],
      swell_wave_direction: [[0, 0, 0], [0, 0, 0]],
    },
  };
}

test("borne explicitement l’horizon de prévision", () => {
  const prev = makePrev();
  assert.deepEqual(horizonPrevision(prev), { debutMs: start, finMs: end });
  assert.equal(estDansHorizon(prev, start), true);
  assert.equal(estDansHorizon(prev, end), true);
  assert.equal(estDansHorizon(prev, start - 1), false);
  assert.equal(estDansHorizon(prev, end + 1), false);
  assert.throws(() => previsionsAuPoint(prev, 2, 1, 0, end + 3600000, 43, 5), /Hors horizon/);
});

test("ne fournit pas de prévision d’arrivée sans ETA valide", () => {
  const prev = makePrev();
  assert.equal(previsionAuWaypoint(prev, 2, null), null);
  assert.equal(previsionAuWaypoint(prev, 2, new Date(end + 3600000)), null);
  assert.equal(previsionAuWaypoint(prev, 2, new Date(start)).time, times[0]);
});

test("arrête la simulation à la dernière heure disponible", () => {
  const prev = makePrev();
  const depart = { latitude: 43, longitude: 5 };
  const arrivee = { latitude: 43, longitude: 6 };
  const sim = simulerRoute(
    depart,
    arrivee,
    [arrivee],
    start,
    prev,
    2,
    50,
    100,
    () => 1,
    () => 5,
    30,
    5,
    null,
    1
  );
  assert.equal(sim.eta, null);
  assert.equal(sim.horizonAtteint, true);
  assert.ok(sim.track.every((point) => point.t >= start && point.t <= end));
});

test("marque une position absente ou trop ancienne comme périmée", () => {
  assert.equal(positionEstPerimee(null), true);
  assert.equal(positionEstPerimee(0), false);
  assert.equal(positionEstPerimee(POSITION_MAX_AGE_MIN), false);
  assert.equal(positionEstPerimee(POSITION_MAX_AGE_MIN + 1), true);
});

test("écrit l’horizon dans les métadonnées GPX", () => {
  const point = { lat: 43, lon: 5, t: start, cap: 10, twa: 50, tws: 10, vitesse: 5 };
  const gpx = fabriquerGpx("Test", [point], { debutMs: start, finMs: end, routeComplete: false, horizonAtteint: true, positionPerimee: true, positionAgeMin: 420, runId: "run-1" });
  assert.match(gpx, /<rtx:horizon_debut>2026-01-01T00:00:00\.000Z<\/rtx:horizon_debut>/);
  assert.match(gpx, /<rtx:horizon_fin>2026-01-01T02:00:00\.000Z<\/rtx:horizon_fin>/);
  assert.match(gpx, /<rtx:route_complete>0<\/rtx:route_complete>/);
  assert.match(gpx, /<rtx:horizon_atteint>1<\/rtx:horizon_atteint>/);
  assert.match(gpx, /<rtx:position_perimee>1<\/rtx:position_perimee>/);
  assert.match(gpx, /<rtx:position_age_min>420<\/rtx:position_age_min>/);
  assert.match(gpx, /<rtx:run_id>run-1<\/rtx:run_id>/);
});
