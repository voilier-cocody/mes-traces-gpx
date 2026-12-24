const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");

function ecrireMockWgrib2(fichier) {
  fs.writeFileSync(fichier, `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const input = args[0];
const output = args[args.indexOf("-csv_long") + 1];
const payload = JSON.parse(fs.readFileSync(input, "utf8").slice(8));
const quote = (v) => '"' + String(v).replace(/"/g, '""') + '"';
const lines = payload.rows.map((r) => [
  quote(r.time0), quote(r.time1), quote(r.time2), quote(r.field), quote(r.ftime), quote(r.level),
  r.longitude, r.latitude, r["grid-value"],
].join(","));
fs.writeFileSync(output, lines.join("\\n") + "\\n");
`);
  fs.chmodSync(fichier, 0o755);
}

function ecrireMockFetch(fichier) {
  fs.writeFileSync(fichier, `
    const fs = require("fs");
    const reponse = (status, data) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      arrayBuffer: async () => data,
      text: async () => data.toString(),
    });
    const quoteTime = (ms) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
    const row = (field, level, lat, lon, value, ms, heure) => ({
      time0: quoteTime(ms - heure * 3600000), time1: quoteTime(ms), time2: quoteTime(ms),
      field, ftime: heure + " hour fcst", level,
      longitude: String(lon), latitude: String(lat), "grid-value": String(value),
    });
    global.fetch = async (url) => {
      fs.appendFileSync(process.env.MOCK_FETCH_LOG, url + "\\n");
      if (process.env.MOCK_FETCH_FAIL === "1") throw new Error("Appel réseau interdit par le test");
      if (url.endsWith(".idx")) {
        return process.env.MOCK_IDX_MISSING === "1" ? reponse(404, Buffer.from("absent")) : reponse(200, Buffer.from("index"));
      }
      const u = new URL(url);
      const file = u.searchParams.get("file");
      const heure = Number(/f(\\d{3})/.exec(file)[1]);
      const dir = u.searchParams.get("dir");
      const cycleMatch = /gfs\\.(\\d{4})(\\d{2})(\\d{2})\\/(00|06|12|18)/.exec(dir);
      const cycleMs = Date.parse(cycleMatch[1] + "-" + cycleMatch[2] + "-" + cycleMatch[3] + "T" + cycleMatch[4] + ":00:00Z");
      const ms = cycleMs + heure * 3600000;
      const left = Number(u.searchParams.get("leftlon"));
      const right = Number(u.searchParams.get("rightlon"));
      const bottom = Number(u.searchParams.get("bottomlat"));
      const top = Number(u.searchParams.get("toplat"));
      const mer = u.pathname.includes("gfswave");
      const pas = mer ? 1 / 6 : 0.25;
      const nx = Math.round((right - left) / pas) + (mer ? 0 : 1);
      const ny = Math.round((top - bottom) / pas) + 1;
      const lons = Array.from({ length: nx }, (_, i) => left + i * pas);
      const lats = Array.from({ length: ny }, (_, i) => bottom + i * pas);
      const rows = [];
      for (const lat of lats) {
        for (const lon of lons) {
          if (mer) {
            const terre = lat === lats[lats.length - 1] && lon === lons[lons.length - 1];
            const wave = 1 + heure / 6;
            const swell = 0.5 + heure / 12;
            const houleAbsente = lat === lats[lats.length - 1] && lon === lons[0];
            const ventAbsent = lat === lats[0] && lon === lons[0];
            if (!terre) {
              rows.push(
                row("HTSGW", "surface", lat, lon, Math.hypot(wave, swell), ms, heure),
                row("DIRPW", "surface", lat, lon, 30, ms, heure)
              );
              if (!ventAbsent) {
                rows.push(
                  row("WVHGT", "surface", lat, lon, wave, ms, heure),
                  row("WVDIR", "surface", lat, lon, heure === 0 ? 350 : heure === 6 ? 355 : 10, ms, heure)
                );
              }
              if (!houleAbsente) {
                rows.push(
                  row("SWELL", "1 in sequence", lat, lon, swell, ms, heure),
                  row("SWDIR", "1 in sequence", lat, lon, 10, ms, heure)
                );
              }
            }
            rows.push(
              row("WVPER", "surface", lat, lon, 8 + heure / 6, ms, heure),
              row("SWPER", "1 in sequence", lat, lon, 12 + heure / 12, ms, heure)
            );
          } else {
            rows.push(
              row("UGRD", "10 m above ground", lat, lon, 3 + heure / 6, ms, heure),
              row("VGRD", "10 m above ground", lat, lon, 4, ms, heure),
              row("GUST", "surface", lat, lon, 10 + heure / 6, ms, heure)
            );
          }
        }
      }
      const header = Buffer.from([0x47, 0x52, 0x49, 0x42, 0, 0, 0, 2]);
      return reponse(200, Buffer.concat([header, Buffer.from(JSON.stringify({ rows }))]));
    };
  `);
}

test("télécharge un cycle NOAA puis évite tout appel tant que le cache est valide", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "noaa-integration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of ["noaa.js", "routage.js", "vent.js", "mer.js", "meteo.js", "fraicheur.js"]) {
    fs.copyFileSync(path.join(__dirname, "../.github/scripts", name), path.join(scripts, name));
  }
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43.4, longitude: 5.03 }));
  fs.writeFileSync(path.join(root, "destination.json"), JSON.stringify({ active: true, latitude: 43.5, longitude: 5.2 }));
  const wgrib2 = path.join(root, "wgrib2-mock");
  const mock = path.join(root, "mock-fetch.cjs");
  const log = path.join(root, "fetch.log");
  ecrireMockWgrib2(wgrib2);
  ecrireMockFetch(mock);

  function run(now, { missing = false, fail = false, horizon = 12 } = {}) {
    return spawnSync(process.execPath, [path.join(scripts, "noaa.js")], {
      encoding: "utf8",
      timeout: 120000,
      env: {
        ...process.env,
        NODE_OPTIONS: `--require=${mock}`,
        NOAA_WGRIB2: wgrib2,
        NOAA_NOW_MS: String(Date.parse(now)),
        NOAA_FORECAST_HOURS: String(horizon),
        NOAA_CYCLE_DELAY_H: "5",
        NOAA_DELAI_MS: "0",
        GITHUB_RUN_ID: "noaa-test",
        MOCK_FETCH_LOG: log,
        MOCK_IDX_MISSING: missing ? "1" : "0",
        MOCK_FETCH_FAIL: fail ? "1" : "0",
      },
    });
  }

  function calls() {
    return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  }

  function files() {
    return {
      vent: fs.readFileSync(path.join(root, "vent-gfs_seamless.json"), "utf8"),
      mer: fs.readFileSync(path.join(root, "mer.json"), "utf8"),
      meteo: fs.readFileSync(path.join(root, "meteo.json"), "utf8"),
    };
  }

  let result = run("2026-12-21T06:18:00Z");
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(calls().length, 8);
  assert.equal(calls().filter((url) => url.endsWith(".idx")).length, 2);
  assert.equal(calls().filter((url) => !url.endsWith(".idx")).length, 6);

  const initial = files();
  const vent = JSON.parse(initial.vent);
  const mer = JSON.parse(initial.mer);
  const meteo = JSON.parse(initial.meteo);
  assert.equal(vent.cycle_id, "2026122100");
  assert.equal(mer.cycle_id, "2026122100");
  assert.equal(mer.periodes_verifiees, true);
  assert.equal(vent.times.length, 13);
  assert.equal(mer.times.length, 13);
  assert.equal(vent.nx, 18);
  assert.equal(vent.ny, 18);
  assert.ok(Math.abs(vent.u[3][0] - 3.5 * 1.9438444924406046) < 1e-5);
  assert.ok(Math.abs(vent.v[3][0] - 4 * 1.9438444924406046) < 1e-5);
  assert.ok(Math.abs(vent.gusts[3][0] - 10.5 * 1.9438444924406046) < 1e-5);
  assert.equal(mer.wind_wave_height[3][0], 1.5);
  assert.equal(mer.wind_wave_period[3][0], 8.5);
  assert.equal(mer.swell_wave_period[3][0], 12.25);
  assert.equal(mer.wind_wave_direction[3][0], 352.5);
  assert.equal(mer.wind_wave_direction[9][0], 2.5);
  assert.ok(mer.swell_wave_height.every((ligne) => ligne.every((v) => v < 99)));
  assert.equal(mer.wind_wave_cells_estimated, 3);
  assert.equal(mer.wind_wave_estimation_method, "energy_difference_dirpw");
  const celluleVentEstime = (mer.ny - 1) * mer.nx;
  assert.ok(Math.abs(mer.wind_wave_height[0][celluleVentEstime] - 1) < 1e-6);
  assert.equal(mer.wind_wave_direction[0][celluleVentEstime], 30);
  assert.equal(mer.swell_cells_estimated, 3);
  assert.equal(mer.noaa_land_cells_count, 1);
  assert.deepEqual(mer.noaa_land_cells, [mer.nx - 1]);
  assert.ok(mer.land_cells_extrapolated >= 1);
  assert.equal(mer.swell_estimation_method, "energy_difference_dirpw");
  assert.equal(mer.partition_ratio_cells_estimated, 0);
  assert.equal(mer.partition_ratio_estimation_method, "nearest_valid_energy_ratio_dirpw");
  assert.ok(Math.abs(mer.swell_wave_height[0][0] - 0.5) < 1e-6);
  assert.equal(mer.swell_wave_direction[0][0], 30);
  assert.deepEqual(meteo.modeles_disponibles, ["gfs_seamless"]);
  assert.equal(meteo.hourly.length, 13);
  assert.equal(meteo.hourly[3].wave_period_s, 8.5);
  assert.equal(meteo.hourly[3].swell_period_s, 12.3);
  assert.equal(meteo.current.time, "2026-12-21T06:00");

  result = run("2026-12-21T06:18:00Z", { fail: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /aucun appel NOMADS/);
  assert.equal(calls().length, 8);
  assert.deepEqual(files(), initial);

  const ancienCache = JSON.parse(initial.mer);
  delete ancienCache.periodes_verifiees;
  delete ancienCache.wind_wave_period;
  delete ancienCache.swell_wave_period;
  fs.writeFileSync(path.join(root, "mer.json"), JSON.stringify(ancienCache));
  result = run("2026-12-21T06:18:00Z");
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /antérieur aux périodes/);
  assert.equal(calls().length, 16);
  assert.deepEqual(files(), initial);

  result = run("2026-12-21T06:18:00Z", { fail: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /aucun appel NOMADS/);
  assert.equal(calls().length, 16);

  result = run("2026-12-21T11:18:00Z", { missing: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout + result.stderr, /conservation du cache 2026122100/);
  assert.equal(calls().length, 17);
  assert.deepEqual(files(), initial);

  result = run("2026-12-21T12:18:00Z", { missing: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Aucun cycle NOAA complet et aucun cache NOAA valide/);
  assert.equal(calls().length, 19);
  assert.deepEqual(files(), initial);

  result = run("2026-12-21T12:18:00Z");
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(calls().length, 27);
  const suivant = JSON.parse(files().vent);
  assert.equal(suivant.cycle_id, "2026122106");
  assert.equal(suivant.times.length, 13);

  result = run("2026-12-21T12:18:00Z", { horizon: 24 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(calls().length, 39);
  assert.equal(JSON.parse(files().vent).times.length, 25);
  assert.equal(JSON.parse(files().meteo).forecast_hours, 24);
});

test("le routeur NOAA ne retombe jamais sur Open-Meteo", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "noaa-sans-repli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of ["routage.js", "fraicheur.js"]) {
    fs.copyFileSync(path.join(__dirname, "../.github/scripts", name), path.join(scripts, name));
  }
  const now = Date.now();
  const times = [new Date(now - 3600000).toISOString().slice(0, 16), new Date(now + 3600000).toISOString().slice(0, 16)];
  const serie = () => [[1, 1, 1, 1], [1, 1, 1, 1]];
  fs.writeFileSync(path.join(root, "mer.json"), JSON.stringify({
    updatedAt: new Date(now).toISOString(),
    source: "NOAA NOMADS GFS-Wave",
    times,
    nx: 2,
    ny: 2,
    lo1: 0,
    la1: 50,
    dx: 50,
    dy: 50,
    wind_wave_height: serie(),
    wind_wave_direction: serie(),
    swell_wave_height: serie(),
    swell_wave_direction: serie(),
  }));
  const log = path.join(root, "fetch.log");
  const check = path.join(root, "check.cjs");
  fs.writeFileSync(check, `
    const fs = require("fs");
    const { previsionsRoute } = require(${JSON.stringify(path.join(scripts, "routage.js"))});
    global.fetch = async () => { fs.writeFileSync(${JSON.stringify(log)}, "appel"); throw new Error("réseau interdit"); };
    previsionsRoute([{ latitude: 43, longitude: 5 }], null, Date.now())
      .then(() => process.exit(0))
      .catch((error) => { console.error(error.message); process.exit(2); });
  `);
  const result = spawnSync(process.execPath, [check], {
    encoding: "utf8",
    env: { ...process.env, METEO_SOURCE: "noaa" },
  });
  assert.equal(result.status, 2, result.stderr || result.stdout);
  assert.match(result.stderr, /aucun repli Open-Meteo/);
  assert.equal(fs.existsSync(log), false);
});
