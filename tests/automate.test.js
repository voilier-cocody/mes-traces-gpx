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
