const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("réessaie les notifications et ne confirme pas une fin sans routage", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alertes-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const script = path.join(scripts, "alertes.js");
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/alertes.js"), script);

  const mock = path.join(root, "mock-fetch.cjs");
  const log = path.join(root, "fetch.log");
  fs.writeFileSync(mock, "const fs=require('fs');global.fetch=async()=>{fs.appendFileSync(process.env.MOCK_FETCH_LOG,'appel\\n');if(process.env.MOCK_FETCH_FAIL==='1')return{ok:false,status:500,text:async()=> 'erreur'};return{ok:true,status:200,text:async()=> '{}'};};");

  const meteoPath = path.join(root, "meteo.json");
  const alertesPath = path.join(root, "alertes.json");
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43, longitude: 5, date: new Date().toISOString() }));

  function writeMeteo(wind) {
    const time = new Date(Date.now() + 3600000).toISOString().slice(0, 16);
    fs.writeFileSync(meteoPath, JSON.stringify({
      updatedAt: new Date().toISOString(),
      hourly: [{ time, wind_speed_kn: wind, wind_gusts_kn: 0, wave_height_m: 0, swell_height_m: 0 }],
    }));
  }

  function run({ fail = false, includeRoutes = true } = {}) {
    return spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: `--require=${mock}`,
        MOCK_FETCH_LOG: log,
        MOCK_FETCH_FAIL: fail ? "1" : "0",
        RESEND_API_KEY: "test",
        ALERT_EMAIL: "test@example.com",
        INCLURE_ROUTAGES: includeRoutes ? "true" : "false",
      },
    });
  }

  function state() {
    return JSON.parse(fs.readFileSync(alertesPath, "utf8"));
  }

  function calls() {
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).length : 0;
  }

  writeMeteo(30);
  fs.writeFileSync(alertesPath, JSON.stringify({ active: false }));

  let result = run({ fail: true });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(state().active, true);
  assert.equal(state().notificationActive, false);
  assert.equal(calls(), 1);

  result = run({ fail: true });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(calls(), 2);

  result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state().notificationActive, true);
  assert.equal(calls(), 3);

  result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls(), 3);

  writeMeteo(0);
  result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state().active, false);
  assert.equal(state().notificationActive, false);
  assert.equal(calls(), 4);

  fs.writeFileSync(alertesPath, JSON.stringify({ active: false, notificationActive: true }));
  writeMeteo(0);
  result = run({ includeRoutes: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state().indetermine, true);
  assert.equal(state().notificationActive, true);
  assert.equal(calls(), 4);

  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43, longitude: 5, date: new Date(Date.now() - 7 * 3600000).toISOString() }));
  fs.writeFileSync(alertesPath, JSON.stringify({ active: false, notificationActive: false }));
  writeMeteo(30);
  result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(state().active, true);
  assert.equal(state().indetermine, true);
  assert.equal(state().position_perimee, true);
  assert.equal(state().notificationActive, false);
  assert.equal(calls(), 4);
});
