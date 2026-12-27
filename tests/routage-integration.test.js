const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

test("calcule une route ECMWF complète avec des API simulées et la grille marine dédiée", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "routage-smoke-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/routage.js"), path.join(scripts, "routage.js"));
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/fraicheur.js"), path.join(scripts, "fraicheur.js"));
  fs.copyFileSync(path.join(__dirname, "../polaire.json"), path.join(root, "polaire.json"));
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43.4, longitude: 5.03, date: new Date().toISOString(), source: "test" }));
  fs.writeFileSync(path.join(root, "destination.json"), JSON.stringify({ nom: "Test", latitude: 43.4, longitude: 5.3, active: true, rayonArrivee_mn: 1 }));
  const start = Date.now() - 2 * 3600000;
  const times = Array.from({ length: 72 }, (_, i) => new Date(start + i * 3600000).toISOString().slice(0, 16));
  const serie = (valeur) => Array.from({ length: times.length }, () => [valeur, valeur, valeur, valeur]);
  const modele = "ecmwf_ifs025";
  fs.writeFileSync(path.join(root, `mer-${modele}.json`), JSON.stringify({
    updatedAt: new Date().toISOString(),
    runId: "smoke-run",
    source: "Open-Meteo marine ecmwf_wam025",
    modeleMeteo: modele,
    modeleMarin: "ecmwf_wam025",
    mode_mer: "total",
    times,
    nx: 2,
    ny: 2,
    lo1: 0,
    la1: 50,
    dx: 10,
    dy: 10,
    wave_height: serie(1.2),
    wave_direction: serie(180),
    wave_period: serie(8.4),
  }));

  const mock = path.join(root, "mock.cjs");
  fs.writeFileSync(mock, `
    const fs = require('fs');
    const start = Date.now() - 3600000;
    const times = Array.from({length: 72}, (_, i) => new Date(start + i * 3600000).toISOString().slice(0, 16));
    function response() {
      return { hourly: {
        time: times,
        wind_speed_10m: times.map(() => 10),
        wind_direction_10m: times.map(() => 0),
        wind_gusts_10m: times.map(() => 15)
      } };
    }
    global.fetch = async (url) => {
      fs.appendFileSync(process.env.FETCH_LOG, url + '\\n');
      if (url.includes('marine-api.open-meteo.com')) throw new Error('Appel marine direct interdit');
      const count = new URL(url).searchParams.get('latitude').split(',').length;
      return { ok: true, status: 200, json: async () => Array.from({length: count}, response) };
    };
  `);

  const result = spawnSync(process.execPath, [path.join(scripts, "routage.js")], {
    encoding: "utf8",
    timeout: 120000,
    env: {
      ...process.env,
      NODE_OPTIONS: `--require=${mock}`,
      METEO_SOURCE: "open-meteo",
      MODELE_METEO: modele,
      MODELE_MARIN: "ecmwf_wam025",
      MODE_MER: "total",
      GITHUB_RUN_ID: "smoke-run",
      POSITION_MAX_AGE_MIN: "360",
      FETCH_LOG: path.join(root, "fetch.log"),
    },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const urls = fs.readFileSync(path.join(root, "fetch.log"), "utf8").trim().split("\\n");
  assert.equal(urls.length, 1);
  assert.equal(new URL(urls[0]).searchParams.get("models"), "ecmwf_ifs025");

  const out = JSON.parse(fs.readFileSync(path.join(root, `routage-${modele}.json`), "utf8"));
  assert.equal(out.position_perimee, false);
  assert.equal(out.route_complete, true);
  assert.equal(out.runId, "smoke-run");
  assert.equal(out.vent_run_id, "smoke-run");
  assert.equal(out.mer_run_id, "smoke-run");
  assert.equal(out.donnees_en_cache, false);
  assert.ok(out.horizon_prevision.debut);
  assert.ok(out.horizon_prevision.fin);
  assert.equal(out.type_route, "classique");
  assert.equal(out.mode_mer, "total");
  assert.equal(out.previsionArrivee.mode_mer, "total");
  assert.equal(out.previsionArrivee.wave_height_m, 1.2);
  assert.equal(out.previsionArrivee.wave_period_s, 8.4);
  assert.equal(out.previsionArrivee.swell_height_m, null);
  assert.equal(out.previsionArrivee.swell_period_s, null);

  const outEvitement = JSON.parse(fs.readFileSync(path.join(root, `routage-evitement-${modele}.json`), "utf8"));
  assert.equal(outEvitement.active, true);
  assert.equal(outEvitement.type_route, "evitement");
  assert.equal(outEvitement.reutilise_routage_classique, true);
  assert.equal(outEvitement.eta, out.eta);
  assert.deepEqual(outEvitement.dangersRoute, []);
  assert.ok(fs.existsSync(path.join(root, "routage", `routage-evitement-${modele}.gpx`)));

  const gpx = fs.readFileSync(path.join(root, "routage", `routage-${modele}.gpx`), "utf8");
  assert.match(gpx, /<rtx:run_id>smoke-run<\/rtx:run_id>/);
  assert.match(gpx, /<rtx:donnees_run_id>smoke-run<\/rtx:donnees_run_id>/);
  assert.match(gpx, /<rtx:horizon_debut>/);
  assert.match(gpx, /<rtx:rafales_nd>15<\/rtx:rafales_nd>/);
  assert.doesNotMatch(gpx, /<rtx:rafales_nd>14<\/rtx:rafales_nd>/);
  assert.match(gpx, /<rtx:mode_mer>total<\/rtx:mode_mer>/);
  assert.match(gpx, /<rtx:vagues_m>1.2<\/rtx:vagues_m>/);
  assert.match(gpx, /<rtx:dir_vagues_deg>180<\/rtx:dir_vagues_deg>/);
  assert.match(gpx, /<rtx:periode_vagues_s>8.4<\/rtx:periode_vagues_s>/);
  assert.doesNotMatch(gpx, /houle_m|dir_houle_deg|periode_houle_s/);
});

test("publie un évitement inactif explicite sans faire échouer le classique", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "routage-evitement-impossible-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/routage.js"), path.join(scripts, "routage.js"));
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/fraicheur.js"), path.join(scripts, "fraicheur.js"));
  fs.copyFileSync(path.join(__dirname, "../polaire.json"), path.join(root, "polaire.json"));
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43.4, longitude: 5.03, date: new Date().toISOString() }));
  fs.writeFileSync(path.join(root, "destination.json"), JSON.stringify({ nom: "Test", latitude: 43.4, longitude: 5.3, active: true, rayonArrivee_mn: 1 }));
  const start = Date.now() - 2 * 3600000;
  const times = Array.from({ length: 72 }, (_, i) => new Date(start + i * 3600000).toISOString().slice(0, 16));
  const serie = (valeur) => Array.from({ length: times.length }, () => [valeur, valeur, valeur, valeur]);
  fs.writeFileSync(path.join(root, "mer.json"), JSON.stringify({
    updatedAt: new Date().toISOString(), runId: "smoke-run", times, nx: 2, ny: 2,
    lo1: 0, la1: 50, dx: 10, dy: 10,
    wind_wave_height: serie(1), wind_wave_direction: serie(0),
    swell_wave_height: serie(1), swell_wave_direction: serie(0),
  }));

  const mock = path.join(root, "mock.cjs");
  fs.writeFileSync(mock, `
    const start = Date.now() - 3600000;
    const times = Array.from({length: 72}, (_, i) => new Date(start + i * 3600000).toISOString().slice(0, 16));
    global.fetch = async (url) => {
      const count = new URL(url).searchParams.get('latitude').split(',').length;
      const response = (index) => ({ hourly: {
        time: times,
        wind_speed_10m: times.map(() => process.env.VENT_DEPART_SAFE === '1' && index === 0 ? 10 : 30),
        wind_direction_10m: times.map(() => 0),
        wind_gusts_10m: times.map(() => process.env.VENT_DEPART_SAFE === '1' && index === 0 ? 15 : 35)
      } });
      return { ok: true, status: 200, json: async () => Array.from({length: count}, (_, index) => response(index)) };
    };
  `);
  const result = spawnSync(process.execPath, [path.join(scripts, "routage.js")], {
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, NODE_OPTIONS: `--require=${mock}`, MODELE_METEO: "gfs_seamless", GITHUB_RUN_ID: "smoke-run" },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const classique = JSON.parse(fs.readFileSync(path.join(root, "routage-gfs_seamless.json"), "utf8"));
  const evitement = JSON.parse(fs.readFileSync(path.join(root, "routage-evitement-gfs_seamless.json"), "utf8"));
  assert.equal(classique.active, true);
  assert.ok(classique.dangersRoute.length > 0);
  assert.equal(evitement.active, false);
  assert.equal(evitement.erreur, "aucune_route_sure");
  assert.equal(evitement.eta, null);
  assert.match(evitement.message, /Aucune route d'évitement/);
  const gpx = fs.readFileSync(path.join(root, "routage", "routage-evitement-gfs_seamless.gpx"), "utf8");
  assert.match(gpx, /<rtx:erreur>Aucune route d'évitement/);
  assert.doesNotMatch(gpx, /<trkpt /);

  const limite = spawnSync(process.execPath, [path.join(scripts, "routage.js")], {
    encoding: "utf8",
    timeout: 120000,
    env: {
      ...process.env,
      NODE_OPTIONS: `--require=${mock}`,
      MODELE_METEO: "gfs_seamless",
      GITHUB_RUN_ID: "smoke-run",
      VENT_DEPART_SAFE: "1",
      ISOCHRONE_MAX_ITERATIONS: "50",
    },
  });
  assert.equal(limite.status, 0, limite.stderr || limite.stdout);
  const evitementLimite = JSON.parse(fs.readFileSync(path.join(root, "routage-evitement-gfs_seamless.json"), "utf8"));
  assert.equal(evitementLimite.active, false);
  assert.equal(evitementLimite.erreur, "limite_iterations");
  assert.match(evitementLimite.message, /reste indéterminée/);
  assert.match(evitementLimite.detail_erreur, /Limite de 50 itérations/);
  assert.match(evitementLimite.alerte_sat, /INDETERMINE/);
  const gpxLimite = fs.readFileSync(path.join(root, "routage", "routage-evitement-gfs_seamless.gpx"), "utf8");
  assert.match(gpxLimite, /Routage d'évitement indéterminé/);
});

test("échoue avant tout appel API si la grille marine 2D est absente", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "routage-sans-mer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/routage.js"), path.join(scripts, "routage.js"));
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/fraicheur.js"), path.join(scripts, "fraicheur.js"));
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43.4, longitude: 5.03, date: new Date().toISOString() }));
  fs.writeFileSync(path.join(root, "destination.json"), JSON.stringify({ latitude: 43.4, longitude: 5.3, active: true }));

  const mock = path.join(root, "mock.cjs");
  fs.writeFileSync(mock, "global.fetch = async () => { throw new Error('Réseau interdit'); };\n");
  const result = spawnSync(process.execPath, [path.join(scripts, "routage.js")], {
    encoding: "utf8",
    timeout: 120000,
    env: {
      ...process.env,
      NODE_OPTIONS: `--require=${mock}`,
      MODELE_METEO: "gfs_seamless",
      GITHUB_RUN_ID: "smoke-run",
    },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /grille marine 2D requise/);
  assert.doesNotMatch(result.stderr, /Réseau interdit/);
});
