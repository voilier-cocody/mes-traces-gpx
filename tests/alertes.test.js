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

test("distingue les dangers classiques, l’alternative sûre et l’évitement impossible", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alertes-evitement-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const script = path.join(scripts, "alertes.js");
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/alertes.js"), script);

  const bodyPath = path.join(root, "email.json");
  const mock = path.join(root, "mock-fetch.cjs");
  fs.writeFileSync(mock, "const fs=require('fs');global.fetch=async(url,opts)=>{fs.writeFileSync(process.env.MOCK_BODY,opts.body);return{ok:true,status:200,text:async()=>'{}'};};");
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43, longitude: 5, date: new Date().toISOString() }));
  const hourly = Array.from({ length: 4 }, (_, i) => ({
    time: new Date(Date.now() + (i + 1) * 3600000).toISOString().slice(0, 16),
    wind_speed_kn: 10, wind_gusts_kn: 15, wave_height_m: 1, swell_height_m: 1,
  }));
  fs.writeFileSync(path.join(root, "meteo.json"), JSON.stringify({
    updatedAt: new Date().toISOString(),
    source: "NOAA NOMADS GFS + GFS-Wave",
    modele_actif: "gfs_seamless",
    secours: { actif: true, source_nominale: "Open-Meteo ecmwf_ifs025", raison: "panne <test>" },
    modeles_disponibles: ["gfs_seamless"],
    hourly,
  }));

  function route(evitement, active = true) {
    const eta = new Date(Date.now() + (evitement ? 3 : 2) * 3600000).toISOString();
    return {
      active, eta, eta_dans_prevision: true, duree_h: evitement ? 3 : 2,
      vitesse_moyenne_nd: 5, distance_mn: 20, cap_deg: 90,
      destination: { nom: "Arrivée" }, previsionArrivee: null, position_perimee: false,
      dangersRoute: !evitement && active ? [{
        code: "vent_fort", label: "Vent fort", max: 30, unite: "nd",
        heureMax: new Date(Date.now() + 3600000).toISOString().slice(0, 16), distance_mn: 5,
      }] : [],
      reutilise_routage_classique: false,
      erreur: active ? null : "aucune_route_sure",
      message: active ? null : "Aucune route sûre dans l’horizon.",
    };
  }

  function run() {
    fs.writeFileSync(path.join(root, "alertes.json"), JSON.stringify({ active: false, notificationActive: false }));
    return spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: `--require=${mock}`,
        MOCK_BODY: bodyPath,
        RESEND_API_KEY: "test",
        ALERT_EMAIL: "test@example.com",
        INCLURE_ROUTAGES: "true",
      },
    });
  }

  fs.writeFileSync(path.join(root, "routage-gfs_seamless.json"), JSON.stringify(route(false)));
  fs.writeFileSync(path.join(root, "routage-evitement-gfs_seamless.json"), JSON.stringify(route(true)));
  fs.writeFileSync(path.join(root, "routage-icon_seamless.json"), JSON.stringify(route(false)));
  fs.writeFileSync(path.join(root, "routage-evitement-icon_seamless.json"), JSON.stringify(route(true)));
  fs.writeFileSync(path.join(root, "routage-ecmwf_ifs025.json"), JSON.stringify(route(false)));
  fs.writeFileSync(path.join(root, "routage-evitement-ecmwf_ifs025.json"), JSON.stringify(route(true)));
  let result = run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  let state = JSON.parse(fs.readFileSync(path.join(root, "alertes.json"), "utf8"));
  assert.equal(state.active, true);
  assert.equal(state.dangersRoute.length, 1);
  assert.equal(state.dangersRoute[0].typeRoute, "classique");
  assert.deepEqual(state.echecsEvitement, []);
  assert.equal(state.routages.length, 2);
  assert.equal(state.source_meteo, "NOAA NOMADS GFS + GFS-Wave");
  assert.equal(state.secours.actif, true);
  let email = JSON.parse(fs.readFileSync(bodyPath, "utf8"));
  assert.match(email.subject, /secours NOAA GFS/);
  assert.match(email.html, /secours après échec de Open-Meteo ecmwf_ifs025/);
  assert.match(email.html, /panne &lt;test&gt;/);
  assert.match(email.html, /route classique/);
  assert.match(email.html, /route sûre trouvée/);
  assert.match(email.html, /évitement/);

  fs.writeFileSync(path.join(root, "routage-evitement-gfs_seamless.json"), JSON.stringify(route(true, false)));
  result = run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  state = JSON.parse(fs.readFileSync(path.join(root, "alertes.json"), "utf8"));
  assert.equal(state.active, true);
  assert.equal(state.echecsEvitement.length, 1);
  assert.equal(state.echecsEvitement[0].modele, "gfs_seamless");
  email = JSON.parse(fs.readFileSync(bodyPath, "utf8"));
  assert.match(email.subject, /évitement impossible/);
  assert.match(email.html, /AUCUNE ROUTE SÛRE/);
});

test("distingue la vague totale des partitions dans le détail du routage", () => {
  const source = fs.readFileSync(path.join(__dirname, "../.github/scripts/alertes.js"), "utf8");
  const debut = source.indexOf("function htmlRoutage(");
  const fin = source.indexOf("\nfunction htmlDangersRoute(", debut);
  assert.ok(debut >= 0 && fin > debut);
  const htmlRoutage = new Function(
    "heureFrIso", "heureFr",
    `${source.slice(debut, fin)}\nreturn htmlRoutage;`
  )((iso) => iso, (iso) => iso);
  const route = {
    eta: "2026-01-01T02:00:00Z",
    eta_dans_prevision: true,
    vitesse_moyenne_nd: 5,
    duree_h: 2,
    distance_mn: 10,
    cap_deg: 90,
    destination: { nom: "Arrivée" },
    mode_mer: "total",
    previsionArrivee: {
      time: "2026-01-01T02:00",
      wind_speed_kn: 10,
      wind_direction: 90,
      wave_height_m: 1.2,
      mode_mer: "total",
    },
  };
  const total = htmlRoutage(route, "ecmwf_ifs025");
  assert.match(total, /vague totale 1\.2 m/);
  assert.doesNotMatch(total, /, vagues 1\.2 m/);
  const partitions = htmlRoutage({ ...route, mode_mer: "partitions", previsionArrivee: { ...route.previsionArrivee, mode_mer: "partitions" } }, "gfs_seamless");
  assert.match(partitions, /, vagues 1\.2 m/);
});
