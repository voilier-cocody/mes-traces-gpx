const test = require("node:test");
const assert = require("node:assert/strict");
const { parseDateAIS, normaliserPosition } = require("../.github/scripts/ais.js");

test("convertit les timestamps AIS en secondes et en millisecondes", () => {
  assert.equal(parseDateAIS(1700000000), "2023-11-14T22:13:20.000Z");
  assert.equal(parseDateAIS("1700000000"), "2023-11-14T22:13:20.000Z");
  assert.equal(parseDateAIS(1700000000000), "2023-11-14T22:13:20.000Z");
});

test("rejette une date AIS absente ou invalide", () => {
  assert.throws(() => parseDateAIS(undefined), /sans horodatage/);
  assert.throws(() => parseDateAIS("date-invalide"), /Horodatage AIS invalide/);
});

test("valide les coordonnées avant de produire une position", () => {
  assert.throws(() => normaliserPosition({ latitude: 91, longitude: 5, timestamp: 1700000000 }), /Latitude AIS invalide/);
  assert.throws(() => normaliserPosition({ latitude: 43, longitude: 181, timestamp: 1700000000 }), /Longitude AIS invalide/);
  assert.throws(() => normaliserPosition({ latitude: 43, longitude: 5 }), /sans horodatage/);

  const position = normaliserPosition({ latitude: 43, longitude: 5, timestamp: 1700000000 });
  assert.equal(position.latitude, 43);
  assert.equal(position.longitude, 5);
  assert.equal(position.source, "AIS");
});
