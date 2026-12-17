const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const meteoFile = path.join(__dirname, "../../meteo.json");
const positionFile = path.join(__dirname, "../../position.json");
const alertesFile = path.join(__dirname, "../../alertes.json");
const captureFiles = [
  path.join(__dirname, "../../capture-carte-vent.png"),
  path.join(__dirname, "../../capture-carte-mer.png")
];
const racineDepot = path.join(__dirname, "../..");

// Captures d'écran de la carte (modes Vent et État de la mer) UNIQUEMENT si un e-mail va être envoyé :
// installe Chromium puis lance capture_carte.js. N'échappe jamais le workflow.
function capturerCartes() {
  try {
    execSync("npm ci --no-audit --no-fund", { cwd: racineDepot, stdio: "inherit" });
    execSync("npx playwright install --with-deps chromium", { cwd: racineDepot, stdio: "inherit" });
    execSync(process.execPath + " " + path.join(__dirname, "capture_carte.js"), { cwd: racineDepot, stdio: "inherit" });
  } catch (e) {
    console.warn("Captures non générées (e-mail envoyé sans pièce jointe) :", e.message);
  }
  return captureFiles.filter((f) => fs.existsSync(f));
}

// Fenêtre de surveillance et seuils de danger
const FENETRE_HEURES = 24;
const SEUILS = [
  { code: "vent_fort",  label: "Vent fort",             variable: "wind_speed_kn",  seuil: 25, unite: "nd" },
  { code: "rafales",    label: "Rafales violentes",     variable: "wind_gusts_kn",  seuil: 30, unite: "nd" },
  { code: "vagues",     label: "Mer très forte",        variable: "wave_height_m",  seuil: 2,  unite: "m"  },
  { code: "houle",      label: "Forte houle",           variable: "swell_height_m", seuil: 2,  unite: "m"  }
];

if (!fs.existsSync(meteoFile)) {
  console.error("Erreur : meteo.json introuvable (lancer meteo.js d'abord).");
  process.exit(1);
}

const meteo = JSON.parse(fs.readFileSync(meteoFile, "utf-8"));

let position = null;
if (fs.existsSync(positionFile)) {
  position = JSON.parse(fs.readFileSync(positionFile, "utf-8"));
}

function heureFr(isoUtc) {
  return new Date(isoUtc + "Z").toLocaleString("fr-FR", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "UTC"
  }) + " UTC";
}

async function envoyerEmail(sujet, html, piecesJointes) {
  const key = process.env.RESEND_API_KEY;
  const to = process.env.ALERT_EMAIL;
  if (!key || !to) {
    console.log("Secrets RESEND_API_KEY / ALERT_EMAIL absents : e-mail non envoyé (état quand même enregistré).");
    return false;
  }
  try {
    const payload = {
      from: "Alerte météo <onboarding@resend.dev>",
      to: [to],
      subject: sujet,
      html: html
    };
    if (Array.isArray(piecesJointes)) {
      payload.attachments = piecesJointes.filter((f) => fs.existsSync(f)).map((f) => ({
        filename: path.basename(f),
        content: fs.readFileSync(f).toString("base64")
      }));
      if (payload.attachments.length > 0) {
        console.log("Pièces jointes : " + payload.attachments.map((a) => a.filename).join(", "));
      }
    }
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + key,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      throw new Error("Erreur API Resend: " + response.status + " " + (await response.text()));
    }
    console.log("E-mail envoyé : " + sujet);
    return true;
  } catch (error) {
    console.error("Impossible d'envoyer l'e-mail :", error.message);
    return false;
  }
}

function htmlRisques(risques) {
  return risques.map(function(r) {
    return "<li><b>" + r.label + "</b> : " + r.max + " " + r.unite +
           " (pic prévu le " + heureFr(r.heureMax) + ")</li>";
  }).join("");
}

// Tous les routages actifs, un par modèle météo (routage-<modele>.json écrits par
// routage.js). Le modèle est déduit du nom de fichier.
function lireRoutages() {
  const dir = path.join(__dirname, "../../");
  const fichiers = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => /^routage-.*\.json$/.test(f)).sort()
    : [];
  const out = [];
  for (const f of fichiers) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
      if (r && r.active === true) {
        out.push({ modele: f.replace(/^routage-/, "").replace(/\.json$/, ""), data: r });
      }
    } catch (e) {
      console.warn(f + " illisible, ignoré dans l'alerte.");
    }
  }
  return out;
}

function heureFrIso(iso) {
  return new Date(iso).toLocaleString("fr-FR", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "UTC"
  }) + " UTC";
}

function htmlRoutage(routage, labelModele) {
  if (!routage) return "";
  var d = routage.destination || {};
  var etaTxt = routage.eta
    ? heureFrIso(routage.eta) + (routage.eta_dans_prevision === false ? " (hors fenêtre de prévision)" : "")
    : "inconnue (hors horizon de simulation)";
  var html = "<h3>🎯 Waypoint d'arrivée" + (d.nom ? " : " + d.nom : "") +
    (labelModele ? " — modèle " + labelModele : "") + "</h3><ul>" +
    "<li>Distance : " + routage.distance_mn + " mn — cap " + routage.cap_deg + "°</li>" +
    "<li>ETA (" + (typeof routage.vitesse_moyenne_nd === "number" ? routage.vitesse_moyenne_nd + " nd en moyenne, " : "") +
    "durée " + (typeof routage.duree_h === "number" ? routage.duree_h + " h" : "inconnue") + ") : " + etaTxt + "</li>";
  var p = routage.previsionArrivee;
  if (p) {
    html += "<li>" + (routage.eta ? "Prévu à l'arrivée" : "Prévision au waypoint (faute d'ETA)") +
      " (" + heureFr(p.time) + ") : vent " + p.wind_speed_kn + " nd de " + p.wind_direction + "°";
    if (typeof p.wind_gusts_kn === "number") html += ", rafales " + p.wind_gusts_kn + " nd";
    if (typeof p.wave_height_m === "number") html += ", vagues " + p.wave_height_m + " m";
    html += "</li>";
  }
  return html + "</ul>";
}

// Dangers prévus le long de la route simulée (calculés par routage.js dans chaque
// routage-<modele>.json), groupés par modèle : un danger sur N'IMPORTE QUEL modèle
// déclenche l'alerte.
function htmlDangersRoute(dangers) {
  if (!dangers || dangers.length === 0) return "";
  const parModele = {};
  for (const d of dangers) {
    const m = d.modele || "";
    (parModele[m] = parModele[m] || []).push(d);
  }
  return Object.keys(parModele).map(function(m) {
    return "<h3>🧭 Dangers prévus sur la route" + (m ? " — modèle " + m : "") + "</h3><ul>" +
      parModele[m].map(function(d) {
        return "<li><b>" + d.label + "</b> : " + d.max + " " + d.unite +
          " prévu le " + heureFr(d.heureMax) +
          (typeof d.distance_mn === "number" ? " à " + d.distance_mn + " mn du départ" : "") +
          (typeof d.latitude === "number" ? " (" + d.latitude.toFixed(2) + ", " + d.longitude.toFixed(2) + ")" : "") +
          "</li>";
      }).join("") + "</ul>";
  }).join("");
}

async function verifierAlertes() {
  const maintenant = new Date();
  const routages = lireRoutages();
  const routageRef = routages.find(function(r) { return r.modele === "gfs_seamless"; }) || routages[0] || null;
  // En mode routage (destination active) : on exploite l'horizon de prévision
  // disponible dans meteo.json, mais borné par l'ETA le plus tard des modèles —
  // au-delà de l'arrivée, l'alerte locale ne sert plus (le bateau est à la
  // destination, couvert par sa position courante). Hors routage : fenêtre de 24 h.
  let fenetreHeures = FENETRE_HEURES;
  if (routages.length > 0) {
    let horizonHeures = Infinity;
    if (Array.isArray(meteo.hourly) && meteo.hourly.length > 0) {
      const dernier = new Date(meteo.hourly[meteo.hourly.length - 1].time + "Z");
      horizonHeures = (dernier.getTime() - maintenant.getTime()) / 3600000;
    }
    let etaMaxMs = null;
    for (const r of routages) {
      if (!r.data.eta) continue;
      const t = new Date(r.data.eta).getTime();
      if (etaMaxMs === null || t > etaMaxMs) etaMaxMs = t;
    }
    if (etaMaxMs !== null) {
      fenetreHeures = Math.max(0, Math.min(horizonHeures, (etaMaxMs - maintenant.getTime()) / 3600000));
    } else {
      fenetreHeures = Math.max(FENETRE_HEURES, horizonHeures);
    }
  }
  const limite = new Date(maintenant.getTime() + fenetreHeures * 3600 * 1000);

  // Pour chaque seuil : valeur max atteinte dans la fenêtre et heure de ce max
  const risques = [];
  for (const s of SEUILS) {
    let max = null;
    let heureMax = null;
    for (const h of meteo.hourly || []) {
      const t = new Date(h.time + "Z");
      if (t < maintenant || t > limite) continue;
      const v = h[s.variable];
      if (typeof v !== "number") continue;
      if (max === null || v > max) {
        max = v;
        heureMax = h.time;
      }
    }
    if (max !== null && max >= s.seuil) {
      risques.push({ code: s.code, label: s.label, max: max, unite: s.unite, heureMax: heureMax });
    }
  }

  const dangersRoute = [];
  for (const r of routages) {
    const liste = Array.isArray(r.data.dangersRoute) ? r.data.dangersRoute : [];
    for (const d of liste) dangersRoute.push(Object.assign({ modele: r.modele }, d));
  }
  const active = risques.length > 0 || dangersRoute.length > 0;

  let ancienne = { active: false };
  if (fs.existsSync(alertesFile)) {
    try {
      ancienne = JSON.parse(fs.readFileSync(alertesFile, "utf-8"));
    } catch (e) {
      console.warn("alertes.json illisible, reparti de zéro.");
    }
  }

  const coordonnees = position && typeof position.latitude === "number"
    ? position.latitude.toFixed(3) + ", " + position.longitude.toFixed(3)
    : "inconnue";

  if (active && !ancienne.active) {
    const modelesDangereux = [...new Set(dangersRoute.map(function(d) { return d.modele; }))];
    const sujet = risques.length > 0
      ? "⛔ Alerte météo dans les " + Math.round(fenetreHeures) + " h — position " + coordonnees
      : "⛔ Danger météo prévu sur la route" +
        (modelesDangereux.length > 0 ? " (modèles : " + modelesDangereux.join(", ") + ")" : "") +
        (routageRef && routageRef.data.destination && routageRef.data.destination.nom ? " vers " + routageRef.data.destination.nom : "");
    console.log("DANGER détecté" +
      (risques.length > 0 ? " dans les " + Math.round(fenetreHeures) + " h : " + risques.map(r => r.label).join(", ") : "") +
      (dangersRoute.length > 0 ? " sur la route : " + dangersRoute.map(d => d.label + " [" + d.modele + "]").join(", ") : ""));
    let html = "<h2>⛔ Alerte météo</h2>";
    if (risques.length > 0) {
      html += "<p>Au moins un seuil de danger est prévu dans les prochaines " + Math.round(fenetreHeures) + " h " +
        "autour de la position (" + coordonnees + ") :</p>" +
        "<ul>" + htmlRisques(risques) + "</ul>";
    }
    html += htmlDangersRoute(dangersRoute) +
      routages.map(function(r) { return htmlRoutage(r.data, r.modele); }).join("") +
      "<p>Données : Open-Meteo, " + (meteo.updatedAt || "") + ".</p>";
    await envoyerEmail(sujet, html, capturerCartes());
  } else if (!active && ancienne.active) {
    console.log("Fin d'alerte : plus de danger prévu dans les " + Math.round(fenetreHeures) + " h.");
    await envoyerEmail(
      "✅ Fin d'alerte météo — position " + coordonnees,
      "<h2>✅ Fin d'alerte météo</h2><p>Plus aucun seuil de danger n'est prévu dans les prochaines " +
      Math.round(fenetreHeures) + " h autour de la position (" + coordonnees + ").</p>" +
      routages.map(function(r) { return htmlRoutage(r.data, r.modele); }).join(""),
      capturerCartes()
    );
  } else if (active) {
    console.log("Alerte déjà active, pas de nouvel e-mail. Risques : " +
      risques.map(r => r.label).concat(dangersRoute.map(d => d.label + " [" + d.modele + "] (route)")).join(", "));
  } else {
    console.log("Aucun danger prévu dans les " + Math.round(fenetreHeures) + " h.");
  }

  const out = {
    updatedAt: new Date().toISOString(),
    fenetreHeures: Math.round(fenetreHeures * 10) / 10,
    active: active,
    risques: risques,
    dangersRoute: dangersRoute,
    routages: routages.map(function(r) {
      return { modele: r.modele, eta: r.data.eta || null, duree_h: r.data.duree_h };
    }),
    position: position ? { latitude: position.latitude, longitude: position.longitude } : null
  };
  fs.writeFileSync(alertesFile, JSON.stringify(out, null, 2));
  console.log("Fichier alertes.json mis à jour (active=" + active + ").");
  process.exit(0);
}

verifierAlertes().catch(function(error) {
  console.error("Erreur lors de la vérification des alertes :", error.message);
  process.exit(1);
});
