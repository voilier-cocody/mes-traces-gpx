const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const meteo = fs.readFileSync(path.join(__dirname, "../.github/workflows/meteo.yml"), "utf8");
const ais = fs.readFileSync(path.join(__dirname, "../.github/workflows/ais.yml"), "utf8");

test("conditionne uniquement la planification météo à AUTOMATE_METEO", () => {
  assert.match(meteo, /update-meteo:\n\s+if: \$\{\{ github\.event_name != 'schedule' \|\| vars\.AUTOMATE_METEO != 'false' \}\}/);
  assert.match(meteo, /workflow_dispatch:/);
  assert.doesNotMatch(ais, /AUTOMATE_METEO/);
});

test("confie le nominal ECMWF et le secours NOAA à l’organisateur atomique", () => {
  assert.match(meteo, /node \.github\/scripts\/previsions\.js/);
  assert.doesNotMatch(meteo, /METEO_SOURCE:\s*noaa/);
  assert.doesNotMatch(meteo, /steps\.routage\.outcome/);
  assert.match(meteo, /git add meteo\.json alertes\.json mer\.json/);
  assert.match(meteo, /git add meteo-\*\.json 2>\/dev\/null \|\| true\n\s+git add mer-\*\.json/);
});
