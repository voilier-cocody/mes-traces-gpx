const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  MODELE_NOMINAL,
  MODELE_MARIN_NOMINAL,
  MODELE_SECOURS,
  fichiersProduits,
  assainirTexte,
  executerBascule,
} = require("../.github/scripts/previsions.js");

function creerRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "previsions-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, ".github", "scripts"), { recursive: true });
  for (const script of ["vent.js", "mer.js", "meteo.js", "routage.js", "noaa.js"]) {
    fs.writeFileSync(path.join(root, ".github", "scripts", script), "");
  }
  fs.writeFileSync(path.join(root, "position.json"), JSON.stringify({ latitude: 43, longitude: 5 }));
  fs.writeFileSync(path.join(root, "destination.json"), JSON.stringify({ active: false }));
  fs.writeFileSync(path.join(root, "polaire.json"), "{}");
  fs.mkdirSync(path.join(root, "routage"), { recursive: true });
  fs.writeFileSync(path.join(root, "routage", "masque-terre.json"), "{}");
  fs.writeFileSync(path.join(root, "meteo.json"), JSON.stringify({ source: "ANCIEN", modeles_disponibles: ["ancien"] }));
  fs.writeFileSync(path.join(root, "mer.json"), "ancien-mer");
  return root;
}

function creerRunner(calls, { failPrimary = null, failFallback = null, omit = null, primaryMessage = "panne api_key=secret" } = {}) {
  return (command, args, options) => {
    const script = path.basename(args[0]);
    const repo = path.resolve(path.dirname(args[0]), "../..");
    const env = options.env;
    const source = env.METEO_SOURCE;
    calls.push({ script, source, modele: env.MODELE_METEO, marin: env.MODELE_MARIN, modeMer: env.MODE_MER, repo });
    if (source === "open-meteo" && script === failPrimary) {
      return { status: 1, stdout: "", stderr: primaryMessage };
    }
    if (source === "noaa" && script === failFallback) {
      return { status: 1, stdout: "", stderr: "panne NOAA" };
    }
    if (source === "open-meteo" && script === "vent.js") {
      fs.writeFileSync(path.join(repo, `vent-${env.MODELE_METEO}.json`), "partiel-ecmwf");
    }
    if (script === "routage.js") {
      for (const relatif of fichiersProduits(source, env.MODELE_METEO)) {
        if (relatif === omit) continue;
        const destination = path.join(repo, relatif);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        const contenu = relatif.startsWith("meteo")
          ? JSON.stringify({
              source: source === "noaa" ? "NOAA NOMADS GFS + GFS-Wave" : `Open-Meteo ${env.MODELE_METEO}`,
              hourly: [],
            })
          : `${source}-${relatif}`;
        fs.writeFileSync(destination, contenu);
      }
    }
    return { status: 0, stdout: "", stderr: "" };
  };
}

function lireJson(root, fichier) {
  return JSON.parse(fs.readFileSync(path.join(root, fichier), "utf8"));
}

test("publie ECMWF IFS et WAM ensemble sans appeler le secours NOAA", (t) => {
  const root = creerRepo(t);
  const calls = [];
  const meteo = executerBascule({ repo: root, runner: creerRunner(calls), env: {} });

  assert.deepEqual(calls.map((c) => c.script), ["vent.js", "mer.js", "meteo.js", "routage.js"]);
  assert.ok(calls.every((c) => c.source === "open-meteo" && c.modele === MODELE_NOMINAL &&
    c.marin === MODELE_MARIN_NOMINAL && c.modeMer === "total"));
  assert.ok(calls.every((c) => c.repo !== root && c.repo.includes("open-meteo")));
  assert.equal(meteo.modele_actif, MODELE_NOMINAL);
  assert.deepEqual(meteo.modeles_disponibles, [MODELE_NOMINAL]);
  assert.deepEqual(meteo.secours, { actif: false });
  assert.equal(lireJson(root, "meteo.json").source, `Open-Meteo ${MODELE_NOMINAL}`);
  assert.equal(fs.readFileSync(path.join(root, `mer-${MODELE_NOMINAL}.json`), "utf8"), `open-meteo-mer-${MODELE_NOMINAL}.json`);
  assert.equal(fs.readFileSync(path.join(root, "mer.json"), "utf8"), "ancien-mer");
  assert.equal(fs.existsSync(path.join(root, `routage-${MODELE_SECOURS}.json`)), false);
});

test("bascule toute la chaîne sur NOAA après un échec ECMWF sans publier les fichiers partiels", (t) => {
  const root = creerRepo(t);
  const calls = [];
  const meteo = executerBascule({
    repo: root,
    runner: creerRunner(calls, { failPrimary: "mer.js" }),
    env: { MODE_MER: "total" },
  });

  assert.deepEqual(calls.map((c) => `${c.source}:${c.script}`), [
    "open-meteo:vent.js",
    "open-meteo:mer.js",
    "noaa:noaa.js",
    "noaa:routage.js",
  ]);
  assert.ok(calls.filter((c) => c.source === "noaa").every((c) =>
    c.modele === MODELE_SECOURS && !c.marin && c.modeMer === "partitions"));
  assert.equal(meteo.modele_actif, MODELE_SECOURS);
  assert.deepEqual(meteo.modeles_disponibles, [MODELE_SECOURS]);
  assert.equal(meteo.secours.actif, true);
  assert.equal(meteo.secours.source_nominale, `Open-Meteo ${MODELE_NOMINAL}`);
  assert.match(meteo.secours.raison, /mer\.js/);
  assert.doesNotMatch(JSON.stringify(meteo.secours), /secret/);
  assert.match(meteo.secours.raison, /\[masqué\]/);
  assert.equal(lireJson(root, "meteo.json").source, "NOAA NOMADS GFS + GFS-Wave");
  assert.equal(fs.readFileSync(path.join(root, "mer.json"), "utf8"), "noaa-mer.json");
  assert.equal(fs.existsSync(path.join(root, `vent-${MODELE_NOMINAL}.json`)), false);
  assert.equal(fs.existsSync(path.join(root, `mer-${MODELE_NOMINAL}.json`)), false);
  assert.equal(fs.existsSync(path.join(root, `routage-${MODELE_NOMINAL}.json`)), false);
});

test("ne masque pas une absence de route ECMWF par un routage NOAA", (t) => {
  const root = creerRepo(t);
  const avant = fs.readFileSync(path.join(root, "meteo.json"), "utf8");
  const calls = [];
  assert.throws(() => executerBascule({
    repo: root,
    runner: creerRunner(calls, {
      failPrimary: "routage.js",
      primaryMessage: "Aucun routage isochrone sûr ne rejoint la destination",
    }),
    env: {},
  }), /Aucun routage isochrone sûr/);

  assert.equal(calls.some((c) => c.source === "noaa"), false);
  assert.equal(fs.readFileSync(path.join(root, "meteo.json"), "utf8"), avant);
});

test("ne modifie aucun fichier publié si ECMWF et NOAA échouent", (t) => {
  const root = creerRepo(t);
  const avant = fs.readFileSync(path.join(root, "meteo.json"), "utf8");
  const calls = [];
  assert.throws(() => executerBascule({
    repo: root,
    runner: creerRunner(calls, { failPrimary: "vent.js", failFallback: "noaa.js" }),
    env: {},
  }), /Échec Open-Meteo.*échec du secours NOAA/);

  assert.equal(fs.readFileSync(path.join(root, "meteo.json"), "utf8"), avant);
  assert.equal(fs.readFileSync(path.join(root, "mer.json"), "utf8"), "ancien-mer");
  assert.equal(fs.existsSync(path.join(root, `routage-${MODELE_SECOURS}.json`)), false);
  assert.equal(fs.existsSync(path.join(root, `vent-${MODELE_NOMINAL}.json`)), false);
});

test("refuse une promotion incomplète sans basculer ni modifier les fichiers actifs", (t) => {
  const root = creerRepo(t);
  const avant = fs.readFileSync(path.join(root, "meteo.json"), "utf8");
  const calls = [];
  const omit = `routage/routage-${MODELE_NOMINAL}.gpx`;
  assert.throws(() => executerBascule({
    repo: root,
    runner: creerRunner(calls, { omit }),
    env: {},
  }), new RegExp(`Produit actif manquant : ${omit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  assert.equal(calls.some((c) => c.source === "noaa"), false);
  assert.equal(fs.readFileSync(path.join(root, "meteo.json"), "utf8"), avant);
  assert.equal(fs.existsSync(path.join(root, `vent-${MODELE_NOMINAL}.json`)), false);
});

test("masque les secrets dans les erreurs conservées", () => {
  const texte = assainirTexte("Authorization: Bearer secret https://example.test/?api_key=secret&token=abc");
  assert.doesNotMatch(texte, /secret|abc/);
  assert.match(texte, /\[masqué\]/);
});
