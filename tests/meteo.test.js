const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  calculerDelaiRetry,
  getJson,
  cacheMeteoValide,
  MAX_TENTATIVES,
} = require("../.github/scripts/meteo.js");

function reponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (nom) => headers[nom.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => typeof body === "string" ? body : JSON.stringify(body),
  };
}

function mockerDelais(t) {
  const original = global.setTimeout;
  t.after(() => { global.setTimeout = original; });
  global.setTimeout = (fn) => { fn(); return null; };
}

test("calcule les délais 429, Retry-After et backoff exponentiel", () => {
  assert.equal(calculerDelaiRetry(429, null, 1), 60000);
  assert.equal(calculerDelaiRetry(429, "2", 1), 2000);
  assert.equal(calculerDelaiRetry(429, "0", 1), 1000);
  assert.equal(calculerDelaiRetry(500, null, 1), 10000);
  assert.equal(calculerDelaiRetry(500, null, 3), 40000);
  assert.equal(calculerDelaiRetry(500, null, 6), 60000);
});

test("réessaie un 429 puis retourne la réponse JSON", async (t) => {
  mockerDelais(t);
  const fetchOriginal = global.fetch;
  t.after(() => { global.fetch = fetchOriginal; });
  let appels = 0;
  global.fetch = async () => {
    appels++;
    return appels === 1
      ? reponse(429, { error: true, reason: "limite" }, { "retry-after": "2" })
      : reponse(200, { ok: true });
  };

  const data = await getJson("https://example.test/meteo");
  assert.deepEqual(data, { ok: true });
  assert.equal(appels, 2);
});

test("réessaie une erreur réseau transitoire", async (t) => {
  mockerDelais(t);
  const fetchOriginal = global.fetch;
  t.after(() => { global.fetch = fetchOriginal; });
  let appels = 0;
  global.fetch = async () => {
    appels++;
    if (appels === 1) throw new TypeError("fetch failed");
    return reponse(200, { ok: true });
  };

  const data = await getJson("https://example.test/meteo");
  assert.deepEqual(data, { ok: true });
  assert.equal(appels, 2);
});

test("échoue avec le détail API après épuisement des essais", async (t) => {
  mockerDelais(t);
  const fetchOriginal = global.fetch;
  t.after(() => { global.fetch = fetchOriginal; });
  let appels = 0;
  global.fetch = async () => {
    appels++;
    return reponse(429, "limite minutée", { "retry-after": "0" });
  };

  await assert.rejects(() => getJson("https://example.test/meteo"), /Erreur API \(429\).*limite minutée/);
  assert.equal(appels, MAX_TENTATIVES);
});

test("ne réessaie pas une erreur 400", async (t) => {
  const fetchOriginal = global.fetch;
  t.after(() => { global.fetch = fetchOriginal; });
  let appels = 0;
  global.fetch = async () => {
    appels++;
    return reponse(400, "paramètre invalide");
  };

  await assert.rejects(() => getJson("https://example.test/meteo"), /Erreur API \(400\).*paramètre invalide/);
  assert.equal(appels, 1);
});

test("accepte un cache météo frais à la même position et refuse son expiration", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  const position = { latitude: 43.4, longitude: 5.03 };
  const data = {
    ...position,
    updatedAt: new Date(now - 2 * 3600000).toISOString(),
    runId: "ancien-run",
    hourly: [{ time: "2026-01-01T00:00" }, { time: "2026-01-02T00:00" }],
  };

  assert.equal(cacheMeteoValide(data, position, now), true);
  assert.equal(cacheMeteoValide(data, { latitude: 43.5, longitude: 5.03 }, now), false);
  assert.equal(cacheMeteoValide({
    ...data,
    updatedAt: new Date(now - 7 * 3600000).toISOString(),
  }, position, now), false);
  assert.equal(cacheMeteoValide({
    ...data,
    hourly: [{ time: "2025-12-30T00:00" }, { time: "2025-12-31T00:00" }],
  }, position, now), false);
});

test("getMeteo utilise le cache frais mais jamais un cache périmé", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meteo-cache-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const script = path.join(scripts, "meteo.js");
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/meteo.js"), script);
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/fraicheur.js"), path.join(scripts, "fraicheur.js"));
  const position = { latitude: 43.4, longitude: 5.03 };
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify(position));
  const now = Date.now();
  const cache = {
    ...position,
    updatedAt: new Date(now).toISOString(),
    runId: "ancien-run",
    hourly: [
      { time: new Date(now - 3600000).toISOString().slice(0, 16) },
      { time: new Date(now + 3600000).toISOString().slice(0, 16) },
    ],
  };
  const meteoPath = path.join(root, "meteo.json");
  fs.writeFileSync(meteoPath, JSON.stringify(cache));

  const log = path.join(root, "fetch.log");
  const mock = path.join(root, "mock.cjs");
  fs.writeFileSync(mock, `
    const fs = require("fs");
    global.fetch = async () => {
      fs.appendFileSync(process.env.MOCK_FETCH_LOG, "appel\\n");
      return { ok: false, status: 400, text: async () => "quota", json: async () => ({}) };
    };
  `);
  const run = () => spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: `--require=${mock}`, MOCK_FETCH_LOG: log },
  });

  let result = run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /cache fraîche/);
  assert.equal(fs.existsSync(log), false);

  fs.writeFileSync(meteoPath, JSON.stringify({
    ...cache,
    updatedAt: new Date(now - 7 * 3600000).toISOString(),
  }));
  result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Erreur API \(400\)/);
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 1);
});

test("getMeteo écrit meteo.json avec les API simulées", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meteo-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const script = path.join(scripts, "meteo.js");
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/meteo.js"), script);
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/fraicheur.js"), path.join(scripts, "fraicheur.js"));
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43.4, longitude: 5.03 }));

  const mock = path.join(root, "mock.cjs");
  fs.writeFileSync(mock, `
    const times = ["2026-01-01T00:00", "2026-01-01T01:00"];
    global.fetch = async (url) => ({
      ok: true,
      status: 200,
      json: async () => url.includes("marine-api")
        ? {
            current: { time: times[0], wind_wave_height: 1.2, wind_wave_direction: 180, wind_wave_period: 8.4, swell_wave_height: 0.8, swell_wave_direction: 190, swell_wave_period: 12.6, sea_surface_temperature: 14.5 },
            hourly: { time: times, wind_wave_height: [1.2, 1.3], wind_wave_period: [8.4, 8.6], swell_wave_height: [0.8, 0.9], swell_wave_period: [12.6, 12.8] }
          }
        : {
            current: { time: times[0], wind_speed_10m: 10, wind_direction_10m: 90, wind_gusts_10m: 15 },
            hourly: { time: times, wind_speed_10m: [10, 11], wind_direction_10m: [90, 100], wind_gusts_10m: [15, 16] }
          }
    });
  `);

  const result = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: `--require=${mock}` },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const out = JSON.parse(fs.readFileSync(path.join(root, "meteo.json"), "utf8"));
  assert.equal(out.latitude, 43.4);
  assert.equal(out.longitude, 5.03);
  assert.equal(out.current.wind_speed_kn, 10);
  assert.equal(out.current.wave_height_m, 1.2);
  assert.equal(out.current.wave_period_s, 8.4);
  assert.equal(out.current.swell_period_s, 12.6);
  assert.equal(out.hourly.length, 2);
  assert.equal(out.hourly[1].wind_speed_kn, 11);
  assert.equal(out.hourly[1].wave_period_s, 8.6);
  assert.equal(out.hourly[1].swell_period_s, 12.8);
});

test("getMeteo utilise uniquement la vague totale ECMWF WAM et sépare les fichiers de sortie", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meteo-ecmwf-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, ".github", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  const script = path.join(scripts, "meteo.js");
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/meteo.js"), script);
  fs.copyFileSync(path.join(__dirname, "../.github/scripts/fraicheur.js"), path.join(scripts, "fraicheur.js"));
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43.4, longitude: 5.03 }));

  const mock = path.join(root, "mock.cjs");
  const urlsFile = path.join(root, "urls.log");
  fs.writeFileSync(mock, `
    const fs = require("fs");
    const times = ["2026-01-01T00:00", "2026-01-01T01:00"];
    global.fetch = async (url) => {
      fs.appendFileSync(process.env.MOCK_URLS, url + "\\n");
      return { ok: true, status: 200, json: async () => url.includes("marine-api")
        ? {
            current: { wave_height: 1.2, wave_direction: 180, wave_period: 8.4 },
            hourly: { time: times, wave_height: [1.2, 1.3], wave_period: [8.4, 8.6] }
          }
        : {
            current: { time: times[0], wind_speed_10m: 10, wind_direction_10m: 90, wind_gusts_10m: 15 },
            hourly: { time: times, wind_speed_10m: [10, 11], wind_direction_10m: [90, 100], wind_gusts_10m: [15, 16] }
          }
      };
    };
  `);

  const result = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: `--require=${mock}`,
      MODELE_METEO: "ecmwf_ifs025",
      MODELE_MARIN: "ecmwf_wam025",
      MODE_MER: "total",
      MOCK_URLS: urlsFile,
    },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const urls = fs.readFileSync(urlsFile, "utf8").trim().split("\n").map((url) => new URL(url));
  assert.equal(urls.length, 2);
  assert.equal(urls[0].searchParams.get("models"), "ecmwf_ifs025");
  assert.equal(urls[1].searchParams.get("models"), "ecmwf_wam025");
  assert.equal(urls[1].searchParams.get("current"), "wave_height,wave_direction,wave_period");
  assert.equal(urls[1].searchParams.get("hourly"), "wave_height,wave_period");
  assert.doesNotMatch(urls[1].href, /wind_wave|swell_wave|sea_surface_temperature/);
  assert.equal(fs.existsSync(path.join(root, "meteo.json")), false);
  const out = JSON.parse(fs.readFileSync(path.join(root, "meteo-ecmwf_ifs025.json"), "utf8"));
  assert.equal(out.source, "Open-Meteo ecmwf_ifs025");
  assert.equal(out.modeleMeteo, "ecmwf_ifs025");
  assert.equal(out.modeleMarin, "ecmwf_wam025");
  assert.equal(out.mode_mer, "total");
  assert.equal(out.current.wave_height_m, 1.2);
  assert.equal(out.current.wave_direction, 180);
  assert.equal(out.current.wave_period_s, 8.4);
  assert.equal(out.current.swell_height_m, null);
  assert.equal(out.current.swell_direction, null);
  assert.equal(out.current.swell_period_s, null);
  assert.equal(out.current.sea_surface_temperature_c, null);
  assert.equal(out.hourly[1].wave_height_m, 1.3);
  assert.equal(out.hourly[1].wave_period_s, 8.6);
  assert.equal(out.hourly[1].swell_height_m, null);
  assert.equal(out.hourly[1].swell_period_s, null);
  assert.deepEqual(out.modeles_disponibles, ["ecmwf_ifs025"]);
});
