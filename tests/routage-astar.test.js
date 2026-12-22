const test = require("node:test");
const assert = require("node:assert/strict");
const { routageIsochrone, estRotationReculInterdite } = require("../.github/scripts/routage.js");

const START = Date.parse("2026-01-01T00:00:00Z");
const RAYON_TERRE_MN = 3440.065;

function toRad(d) { return d * Math.PI / 180; }
function ecartCap(a, b) { return ((a - b + 540) % 360) - 180; }

function distanceMn(a, b) {
  const lat1 = toRad(a.latitude ?? a.lat), lon1 = toRad(a.longitude ?? a.lon);
  const lat2 = toRad(b.latitude ?? b.lat), lon2 = toRad(b.longitude ?? b.lon);
  const h = Math.sin((lat2 - lat1) / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2;
  return 2 * RAYON_TERRE_MN * Math.asin(Math.min(1, Math.sqrt(h)));
}

function makePrev(hours, wdir) {
  const times = Array.from({ length: hours + 1 }, (_, i) => new Date(START + i * 3600000).toISOString().slice(0, 16));
  const vent = Array(hours + 1).fill(10);
  const direction = Array(hours + 1).fill(wdir);
  const rafales = Array(hours + 1).fill(15);
  return {
    times,
    forecast: {
      wind_speed_10m: [vent, vent],
      wind_direction_10m: [direction, direction],
      wind_gusts_10m: [rafales, rafales],
    },
    grilleMer: {
      couvre: () => true,
      merAuTemps: () => ({ wave: 1, waveDir: wdir, swell: 1, swellDir: wdir }),
    },
  };
}

function calculer({ depart = { latitude: 43, longitude: 5 }, arrivee, hours = 12, wdir = 0, twaMin = 30, rayon = 5, masque = null, prev = null, evitement = false, options = {} }) {
  const distanceTotale = distanceMn(depart, arrivee);
  return routageIsochrone(
    depart,
    arrivee,
    START,
    prev || makePrev(hours, wdir),
    2,
    distanceTotale,
    distanceTotale,
    () => 5,
    () => 5,
    twaMin,
    rayon,
    masque,
    1,
    5,
    evitement,
    options
  );
}

function assertSegmentsHorsTerre(track, estSurTerre) {
  for (let i = 1; i < track.length; i++) {
    const a = track[i - 1], b = track[i];
    const distance = distanceMn(a, b);
    const pas = Math.max(1, Math.ceil(distance / 0.25));
    for (let k = 0; k <= pas; k++) {
      const f = k / pas;
      const point = { latitude: a.lat + (b.lat - a.lat) * f, longitude: a.lon + (b.lon - a.lon) * f };
      assert.equal(estSurTerre(point.latitude, point.longitude, 0), false, `Segment ${i} touchant la terre à ${point.latitude},${point.longitude}`);
    }
  }
}

test("A* trouve la route directe optimale et borne le dernier segment", () => {
  const arrivee = { latitude: 43, longitude: 6 };
  const sim = calculer({ arrivee, hours: 15, wdir: 0 });
  assert.ok(sim);
  assert.equal(sim.methode, "isochrone");
  assert.equal(sim.margeApprocheMn, null);
  assert.ok(sim.eta);
  const etaOptimale = Math.ceil((distanceMn({ latitude: 43, longitude: 5 }, arrivee) - 5) / 5);
  assert.equal(sim.duree_h, etaOptimale);
  assert.equal(sim.track[sim.track.length - 1].lat, arrivee.latitude);
  assert.equal(sim.track[sim.track.length - 1].lon, arrivee.longitude);
  assert.ok(distanceMn(sim.track[sim.track.length - 2], sim.track[sim.track.length - 1]) <= 5.001);
  assert.ok(sim.track.every((point, i) => i === 0 || point.t >= sim.track[i - 1].t));
});

test("conserve la vitesse d’approche dans les routages classique et évitement", () => {
  for (const evitement of [false, true]) {
    const sim = calculer({ arrivee: { latitude: 43, longitude: 6 }, hours: 15, wdir: 0, evitement });
    assert.ok(sim);
    const avantDernier = sim.track[sim.track.length - 2];
    const precedent = sim.track[sim.track.length - 3];
    const destination = sim.track[sim.track.length - 1];
    assert.ok(avantDernier.vitesse > 0);
    assert.equal(avantDernier.vitesse, precedent.vitesse);
    assert.equal(avantDernier.auMoteur, precedent.auMoteur);
    assert.equal(avantDernier.attente, precedent.attente);
    assert.equal(destination.vitesse, 0);
  }
});

test("A* respecte l’angle mort pendant un près", () => {
  const sim = calculer({
    arrivee: { latitude: 43.2, longitude: 5 },
    hours: 10,
    wdir: 0,
    twaMin: 52,
    rayon: 1,
  });
  assert.ok(sim);
  const mobiles = sim.track.filter((point) => point.vitesse > 0 && !point.auMoteur);
  assert.ok(mobiles.length > 0);
  assert.ok(mobiles.every((point) => point.twa >= 51.9));
  assert.ok(new Set(mobiles.map((point) => Math.round(point.cap))).size >= 2);
});

test("A* contourne une bande de terre y compris sur le segment final", () => {
  const estSurTerre = (lat, lon) => lat > 43.05 && lat < 43.15 && lon > 4.9 && lon < 5.1;
  const sim = calculer({
    arrivee: { latitude: 43.2, longitude: 5 },
    hours: 15,
    wdir: 90,
    rayon: 1,
    masque: { estSurTerre },
  });
  assert.ok(sim);
  assert.equal(sim.margeApprocheMn, 1);
  assertSegmentsHorsTerre(sim.track, estSurTerre);
});

test("A* accepte une destination en mer dans la marge côtière sans croiser la terre", () => {
  const arrivee = { latitude: 43.2, longitude: 5 };
  const estSurTerre = (lat, lon, marge = 0) => lat > 43.21 - marge / 60;
  assert.equal(estSurTerre(arrivee.latitude, arrivee.longitude, 0), false);
  assert.equal(estSurTerre(arrivee.latitude, arrivee.longitude, 1), true);

  const sim = calculer({
    arrivee,
    hours: 15,
    wdir: 90,
    rayon: 1,
    masque: { estSurTerre },
  });

  assert.ok(sim);
  assert.equal(sim.margeApprocheMn, 0);
  assertSegmentsHorsTerre(sim.track, (lat, lon) => estSurTerre(lat, lon, 0));
});

test("A* accepte le premier segment de sortie lorsque le départ est à terre", () => {
  const estSurTerre = (lat) => lat < 43.01;
  const sim = calculer({
    arrivee: { latitude: 43.2, longitude: 5 },
    hours: 10,
    wdir: 90,
    rayon: 1,
    masque: { estSurTerre },
  });
  assert.ok(sim);
  assertSegmentsHorsTerre(sim.track.slice(1), estSurTerre);
});

test("A* renvoie null plutôt qu’une route gloutonne lorsqu’aucun passage sûr n’existe", () => {
  const diagnostics = {};
  const sim = calculer({
    arrivee: { latitude: 43.2, longitude: 5 },
    hours: 2,
    wdir: 90,
    rayon: 1,
    masque: { estSurTerre: () => true },
    options: { diagnostics },
  });
  assert.equal(sim, null);
  assert.equal(diagnostics.limiteIterationsAtteinte, false);
});

test("A* distingue une limite d’itérations d’une absence de route", () => {
  const diagnostics = {};
  const sim = calculer({
    arrivee: { latitude: 43, longitude: 6 },
    options: { maxIterations: 1, diagnostics },
  });

  assert.equal(sim, null);
  assert.equal(diagnostics.limiteIterationsAtteinte, true);
  assert.equal(diagnostics.maxIterations, 1);
  assert.equal(diagnostics.iterations, 2);
  assert.ok(diagnostics.etatsRestants > 0);
});

function prevAvecVent(ventAuTemps, hours = 20) {
  const prev = makePrev(hours, 0);
  prev.grille = {
    couvre: () => true,
    ventAuTemps: (lat, lon, t) => ({ tws: ventAuTemps(lat, lon, t), wdir: 0, gusts: 15 }),
  };
  return prev;
}

test("l’évitement refuse un danger présent à l’heure du point candidat suivant", () => {
  const arrivee = { latitude: 43, longitude: 6 };
  const prev = prevAvecVent((lat, lon, t) => t === START + 3600000 ? 30 : 10);
  assert.ok(calculer({ arrivee, prev }));
  assert.equal(calculer({ arrivee, prev, evitement: true }), null);
});

test("l’évitement contourne une bande rouge et conserve des points sous les seuils", () => {
  const arrivee = { latitude: 43, longitude: 6 };
  const prev = prevAvecVent((lat, lon) =>
    lon > 5.03 && lon < 5.09 && Math.abs(lat - 43) < 0.02 ? 30 : 10
  );
  const sim = calculer({ arrivee, prev, evitement: true, rayon: 1 });
  assert.ok(sim);
  assert.ok(sim.track.some((point) => Math.abs(point.lat - 43) >= 0.02));
  for (const point of sim.track) {
    const m = prev.grille.ventAuTemps(point.lat, point.lon, point.t);
    assert.ok(m.tws < 25, `Vent rouge à ${point.lat},${point.lon} à ${new Date(point.t).toISOString()}`);
  }
});

test("l’évitement refuse une destination rouge même si l’approche est saine", () => {
  const arrivee = { latitude: 43, longitude: 6 };
  const prev = prevAvecVent((lat, lon) => lon > 5.95 ? 30 : 10);
  assert.ok(calculer({ arrivee, prev, rayon: 1 }));
  assert.equal(calculer({ arrivee, prev, rayon: 1, evitement: true }), null);
});

test("A* ignore les candidats hors de la grille marine sans annuler la route", () => {
  const depart = { latitude: 43, longitude: 5 };
  const arrivee = { latitude: 43, longitude: 6 };
  const prev = prevAvecVent(() => 10);
  prev.grilleMer.couvre = (lat, lon) => lat >= 42.9 && lat <= 43.1 && lon >= 5 && lon <= 6;
  const sim = calculer({ depart, arrivee, prev, rayon: 1, evitement: true });

  assert.ok(sim);
  assert.ok(sim.track.every((point) => prev.grilleMer.couvre(point.lat, point.lon)));
});

test("A* attend sur place plutôt que de zigzaguer quand tous les déplacements sont rouges", () => {
  const depart = { latitude: 43, longitude: 5 };
  const arrivee = { latitude: 43, longitude: 6 };
  const prev = prevAvecVent((lat, lon, t) => {
    const horsDepart = Math.abs(lat - depart.latitude) > 1e-9 || Math.abs(lon - depart.longitude) > 1e-9;
    return horsDepart && t < START + 4 * 3600000 ? 30 : 10;
  });
  const sim = calculer({ depart, arrivee, prev, rayon: 1, evitement: true });

  assert.ok(sim);
  const attentes = sim.track.filter((point) => point.attente);
  assert.equal(attentes.length, 3);
  assert.ok(attentes.every((point) => point.vitesse === 0 && point.lat === depart.latitude && point.lon === depart.longitude));
  assert.equal(sim.duree_h, 3 + Math.ceil((distanceMn(depart, arrivee) - 1) / 5));
  const capsMobiles = sim.track.slice(0, -2).filter((point) => point.vitesse > 0).map((point) => point.cap);
  for (let i = 1; i < capsMobiles.length; i += 1) {
    assert.ok(Math.abs(ecartCap(capsMobiles[i], capsMobiles[i - 1])) <= 30.001);
  }
});

test("interdit les fortes rotations qui éloignent du but uniquement en évitement", () => {
  const arrivee = { latitude: 43, longitude: 6 };
  const noeud = { lat: 43, lon: 5 };
  const versBut = { latitude: 43, longitude: 5.1 };
  const loinDuBut = { latitude: 43, longitude: 4.9 };

  assert.equal(estRotationReculInterdite(noeud, loinDuBut, arrivee, 120, true), true);
  assert.equal(estRotationReculInterdite(noeud, versBut, arrivee, 120, true), false);
  assert.equal(estRotationReculInterdite(noeud, loinDuBut, arrivee, 90, true), false);
  assert.equal(estRotationReculInterdite(noeud, loinDuBut, arrivee, 120, false), false);
});

test("A* n’autorise les attentes qu’avant le premier déplacement", () => {
  const depart = { latitude: 43, longitude: 5 };
  const arrivee = { latitude: 43, longitude: 6 };
  const prev = prevAvecVent((lat, lon, t) => {
    return lon > 5.2 && lon < 5.8 && t >= START + 3600000 && t < START + 5 * 3600000 ? 30 : 10;
  }, 12);
  const sim = calculer({ depart, arrivee, prev, rayon: 1, evitement: true, hours: 12 });

  assert.ok(sim);
  const attentes = sim.track.filter((point) => point.attente);
  assert.ok(attentes.every((point) => point.lat === depart.latitude && point.lon === depart.longitude));
});
