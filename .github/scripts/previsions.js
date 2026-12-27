const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO = path.join(__dirname, "../../");
const MODELE_NOMINAL = "ecmwf_ifs025";
const MODELE_MARIN_NOMINAL = "ecmwf_wam025";
const MODELE_SECOURS = "gfs_seamless";
const SCRIPTS_NOMINAUX = ["vent.js", "mer.js", "meteo.js", "routage.js"];
const SCRIPTS_SECOURS = ["noaa.js", "routage.js"];
const FICHIERS_ENTREE = ["position.json", "destination.json", "polaire.json", "routage/masque-terre.json"];

function copierFichier(source, destination) {
  if (!fs.existsSync(source)) return false;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
  return true;
}

function preparerEspace(repo, destination) {
  fs.mkdirSync(path.join(destination, ".github"), { recursive: true });
  fs.cpSync(path.join(repo, ".github", "scripts"), path.join(destination, ".github", "scripts"), { recursive: true });
  for (const fichier of FICHIERS_ENTREE) {
    copierFichier(path.join(repo, fichier), path.join(destination, fichier));
  }
  for (const nom of fs.readdirSync(repo)) {
    if (/^(?:vent|mer|meteo)(?:-.*)?\.json$/.test(nom)) {
      copierFichier(path.join(repo, nom), path.join(destination, nom));
    }
  }
  return destination;
}

function assainirTexte(texte) {
  return String(texte ?? "")
    .replace(/([?&](?:api_key|apikey|token|key|signature)=)[^&\s]*/gi, "$1[masqué]")
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi, "$1[masqué]")
    .replace(/\b(api_key|apikey|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[masqué]");
}

function journaliser(result) {
  if (result.stdout) process.stdout.write(assainirTexte(result.stdout));
  if (result.stderr) process.stderr.write(assainirTexte(result.stderr));
}

function executerScript(repo, script, env, runner) {
  const result = runner(process.execPath, [path.join(repo, ".github", "scripts", script)], {
    cwd: repo,
    env,
    encoding: "utf8",
    timeout: Number(env.PREVISION_TIMEOUT_MS || 1200000),
    maxBuffer: 16 * 1024 * 1024,
  });
  journaliser(result);
  if (result.error) {
    const error = new Error(`${script} : ${assainirTexte(result.error.message)}`);
    error.script = script;
    throw error;
  }
  if (result.status !== 0) {
    const detail = assainirTexte(result.stderr || result.stdout || `code ${result.status}`)
      .trim().split("\n").slice(-3).join(" ").slice(0, 500);
    const error = new Error(`${script} : ${detail}`);
    error.script = script;
    throw error;
  }
  return result;
}

function executerChaine(repo, scripts, env, runner) {
  for (const script of scripts) executerScript(repo, script, env, runner);
}

function estEchecDonnees(error) {
  if (error.script !== "routage.js") return true;
  return /prévisions|grille|horizon de prévision|position hors|périmée|cache|API|NOAA|Open-Meteo/i.test(error.message) &&
    !/Aucun routage isochrone|Limite de \d+ itérations|aucune route sûre/i.test(error.message);
}

function envPour(source, modele, modeleMarin, modeMer, base) {
  const env = { ...base, METEO_SOURCE: source, MODELE_METEO: modele, MODE_MER: modeMer };
  if (modeleMarin) env.MODELE_MARIN = modeleMarin;
  else delete env.MODELE_MARIN;
  return env;
}

function lireJson(fichier) {
  return JSON.parse(fs.readFileSync(fichier, "utf8"));
}

function fichiersProduits(source, modele) {
  return [
    `vent-${modele}.json`,
    source === "open-meteo" ? `mer-${modele}.json` : "mer.json",
    source === "open-meteo" ? `meteo-${modele}.json` : "meteo.json",
    `routage-${modele}.json`,
    `routage-evitement-${modele}.json`,
    `routage/routage-${modele}.gpx`,
    `routage/routage-evitement-${modele}.gpx`,
  ];
}

function ecrireChangements(repo, changements) {
  const backup = fs.mkdtempSync(path.join(os.tmpdir(), "promotion-meteo-"));
  const commites = [];
  const temporaires = [];
  try {
    for (const [relatif, contenu] of changements) {
      const destination = path.join(repo, relatif);
      const sauvegarde = path.join(backup, relatif);
      const existait = fs.existsSync(destination);
      if (existait) copierFichier(destination, sauvegarde);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const temporaire = path.join(path.dirname(destination), `.${path.basename(destination)}.${process.pid}.tmp`);
      temporaires.push(temporaire);
      fs.writeFileSync(temporaire, contenu);
      fs.renameSync(temporaire, destination);
      commites.push({ relatif, existait });
    }
  } catch (error) {
    for (const { relatif, existait } of commites.reverse()) {
      const destination = path.join(repo, relatif);
      const sauvegarde = path.join(backup, relatif);
      if (existait && fs.existsSync(sauvegarde)) copierFichier(sauvegarde, destination);
      else fs.rmSync(destination, { force: true });
    }
    throw error;
  } finally {
    for (const temporaire of temporaires) fs.rmSync(temporaire, { force: true });
    fs.rmSync(backup, { recursive: true, force: true });
  }
}

function promuProduits(repo, espace, source, modele, raisonSecours) {
  const changements = new Map();
  for (const relatif of fichiersProduits(source, modele)) {
    const sourceFichier = path.join(espace, relatif);
    if (!fs.existsSync(sourceFichier)) throw new Error(`Produit actif manquant : ${relatif}`);
    changements.set(relatif, fs.readFileSync(sourceFichier));
  }
  const fichierMeteo = source === "open-meteo" ? `meteo-${modele}.json` : "meteo.json";
  const meteo = lireJson(path.join(espace, fichierMeteo));
  meteo.modele_actif = modele;
  meteo.modeles_disponibles = [modele];
  meteo.secours = raisonSecours
    ? { actif: true, source_nominale: `Open-Meteo ${MODELE_NOMINAL}`, raison: raisonSecours }
    : { actif: false };
  changements.set("meteo.json", Buffer.from(JSON.stringify(meteo, null, 2)));
  ecrireChangements(repo, changements);
  return meteo;
}

function executerBascule(options = {}) {
  const repo = options.repo || REPO;
  const runner = options.runner || spawnSync;
  const baseEnv = { ...(options.env || process.env) };
  delete baseEnv.METEO_SOURCE;
  delete baseEnv.MODELE_METEO;
  delete baseEnv.MODELE_MARIN;
  delete baseEnv.MODE_MER;
  const tempRoot = options.tempRoot || fs.mkdtempSync(path.join(os.tmpdir(), "previsions-meteo-"));
  const nettoyerTemp = !options.tempRoot;
  try {
    const espaceNominal = path.join(tempRoot, "open-meteo");
    preparerEspace(repo, espaceNominal);
    let erreurNominale = null;
    try {
      executerChaine(
        espaceNominal,
        SCRIPTS_NOMINAUX,
        envPour("open-meteo", MODELE_NOMINAL, MODELE_MARIN_NOMINAL, "total", baseEnv),
        runner
      );
    } catch (error) {
      erreurNominale = error;
    }
    if (erreurNominale && !estEchecDonnees(erreurNominale)) throw erreurNominale;
    if (!erreurNominale) return promuProduits(repo, espaceNominal, "open-meteo", MODELE_NOMINAL, null);

    const raison = assainirTexte(erreurNominale.message).replace(/\s+/g, " ").trim().slice(0, 500);
    console.warn(`Open-Meteo ECMWF indisponible, bascule sur NOAA GFS : ${raison}`);
    const espaceSecours = path.join(tempRoot, "noaa");
    preparerEspace(repo, espaceSecours);
    try {
      executerChaine(
        espaceSecours,
        SCRIPTS_SECOURS,
        envPour("noaa", MODELE_SECOURS, "", "partitions", baseEnv),
        runner
      );
    } catch (error) {
      throw new Error(`Échec Open-Meteo : ${raison} ; échec du secours NOAA : ${assainirTexte(error.message)}`);
    }
    return promuProduits(repo, espaceSecours, "noaa", MODELE_SECOURS, raison);
  } finally {
    if (nettoyerTemp) fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    const meteo = executerBascule();
    console.log(`Source active : ${meteo.source} (${meteo.modele_actif})${meteo.secours.actif ? " — secours NOAA GFS" : ""}.`);
  } catch (error) {
    console.error(assainirTexte(error.message));
    process.exit(1);
  }
}

module.exports = {
  MODELE_NOMINAL,
  MODELE_MARIN_NOMINAL,
  MODELE_SECOURS,
  SCRIPTS_NOMINAUX,
  SCRIPTS_SECOURS,
  preparerEspace,
  assainirTexte,
  executerChaine,
  estEchecDonnees,
  fichiersProduits,
  promuProduits,
  executerBascule,
};
