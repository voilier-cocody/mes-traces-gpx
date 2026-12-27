const fs = require("fs");
const path = require("path");

const meteoFile = path.join(__dirname, "../../meteo.json");
const positionFile = path.join(__dirname, "../../position.json");
const alertesFile = path.join(__dirname, "../../alertes.json");

// Fenêtre de surveillance et seuils de danger
const FENETRE_HEURES = 24;
const SEUILS = [
  { code: "vent_fort",  label: "Vent fort",             variable: "wind_speed_kn",  seuil: 25, unite: "nd" },
  { code: "rafales",    label: "Rafales violentes",     variable: "wind_gusts_kn",  seuil: 30, unite: "nd" },
  { code: "vagues",     label: "Mer très forte",        variable: "wave_height_m",  seuil: 2,  unite: "m"  },
  { code: "houle",      label: "Forte houle",           variable: "swell_height_m", seuil: 2,  unite: "m"  }
];

const POSITION_MAX_AGE_MIN = Math.max(1, Number(process.env.POSITION_MAX_AGE_MIN) || 360);

function agePositionMin(position, maintenantMs) {
  const brut = position && (position.timestamp || position.updatedAt || position.time || position.date);
  if (!brut) return null;
  const ts = typeof brut === "number" ? (brut < 1e12 ? brut * 1000 : brut) : Date.parse(String(brut));
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, Math.round((maintenantMs - ts) / 60000));
}

function positionEstPerimee(ageMin) {
  return ageMin === null || !Number.isFinite(ageMin) || ageMin > POSITION_MAX_AGE_MIN;
}

if (!fs.existsSync(meteoFile)) {
  console.error("Erreur : meteo.json introuvable (lancer meteo.js d'abord).");
  process.exit(1);
}

const meteo = JSON.parse(fs.readFileSync(meteoFile, "utf-8"));
const SECOURS_ACTIF = Boolean(meteo.secours && meteo.secours.actif === true);

function echapperHtml(valeur) {
  return String(valeur ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[c]);
}

function texteSourceMeteo() {
  const modeleMarin = meteo.modeleMarin ? ` + ${meteo.modeleMarin}` : "";
  const source = (meteo.source || "Open-Meteo") + modeleMarin;
  if (!SECOURS_ACTIF) return source;
  const nominal = meteo.secours.source_nominale || "Open-Meteo";
  const raison = typeof meteo.secours.raison === "string" && meteo.secours.raison.trim()
    ? ` (${meteo.secours.raison.trim()})`
    : "";
  return `${source} — secours après échec de ${nominal}${raison}`;
}

let position = null;
if (fs.existsSync(positionFile)) {
  position = JSON.parse(fs.readFileSync(positionFile, "utf-8"));
}

function heureFr(isoUtc) {
  return new Date(isoUtc + "Z").toLocaleString("fr-FR", {
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "UTC"
  }) + " UTC";
}

async function envoyerEmail(sujet, html) {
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

function lireRoutages() {
  const dir = path.join(__dirname, "../../");
  const fichiers = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => /^routage-.*\.json$/.test(f)).sort()
    : [];
  const out = [];
  for (const f of fichiers) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
      const evitement = /^routage-evitement-/.test(f);
      const prefixe = evitement ? /^routage-evitement-/ : /^routage-/;
      if (r && (r.active === true || evitement)) {
        out.push({ modele: f.replace(prefixe, "").replace(/\.json$/, ""), evitement, data: r });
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
    if (typeof p.wave_height_m === "number") {
      const labelMer = p.mode_mer === "total" || routage.mode_mer === "total" ? "vague totale" : "vagues";
      html += ", " + labelMer + " " + p.wave_height_m + " m";
    }
    html += "</li>";
  }
  return html + "</ul>";
}

function htmlDangersRoute(dangers) {
  if (!dangers || dangers.length === 0) return "";
  const parRoute = {};
  for (const d of dangers) {
    const cle = (d.modele || "") + "|" + (d.typeRoute || "classique");
    (parRoute[cle] = parRoute[cle] || []).push(d);
  }
  return Object.keys(parRoute).map(function(cle) {
    const groupe = parRoute[cle];
    const d0 = groupe[0];
    const type = d0.typeRoute === "evitement" ? " d'évitement" : " classique";
    return "<h3>🧭 Dangers prévus sur la route" + type + (d0.modele ? " — modèle " + d0.modele : "") + "</h3><ul>" +
      groupe.map(function(d) {
        return "<li><b>" + d.label + "</b> : " + d.max + " " + d.unite +
          " prévu le " + heureFr(d.heureMax) +
          (typeof d.distance_mn === "number" ? " à " + d.distance_mn + " mn du départ" : "") +
          (typeof d.latitude === "number" ? " (" + d.latitude.toFixed(2) + ", " + d.longitude.toFixed(2) + ")" : "") +
          "</li>";
      }).join("") + "</ul>";
  }).join("");
}

function htmlEvitement(routages) {
  if (!routages || routages.length === 0) return "";
  return "<h3>🛟 Routage d'évitement — seuils rouges interdits</h3><ul>" + routages.map(function(r) {
    if (r.data.active === true) {
      return "<li><b>" + r.modele + "</b> : route sûre trouvée" +
        (r.data.eta ? ", ETA " + heureFrIso(r.data.eta) : "") +
        (r.data.reutilise_routage_classique ? " (route classique déjà sûre)" : "") + "</li>";
    }
    return "<li><b>" + r.modele + "</b> : <b>AUCUNE ROUTE SÛRE</b> — " +
      (r.data.message || "résultat d'évitement inactif ou absent") + "</li>";
  }).join("") + "</ul>";
}

async function verifierAlertes() {
  const maintenant = new Date();
  const positionAgeMin = agePositionMin(position, maintenant.getTime());
  const positionIncertaine = positionEstPerimee(positionAgeMin);
  const routagesIndisponibles = process.env.INCLURE_ROUTAGES === "false";
  const tousRoutages = routagesIndisponibles ? [] : lireRoutages();
  const modelesDisponibles = Array.isArray(meteo.modeles_disponibles) ? meteo.modeles_disponibles : null;
  const routagesLus = modelesDisponibles
    ? tousRoutages.filter((r) => modelesDisponibles.includes(r.modele))
    : tousRoutages;
  const routages = routagesLus.filter((r) => !r.evitement && r.data.active === true);
  const routagesEvitement = routages.map(function(r) {
    return routagesLus.find((e) => e.evitement && e.modele === r.modele) || {
      modele: r.modele,
      evitement: true,
      data: { active: false, message: "Résultat d'évitement absent" }
    };
  });
  const routagesActifs = routages.concat(routagesEvitement.filter((r) => r.data.active === true));
  const routageRef = routages.find(function(r) { return r.modele === "gfs_seamless"; }) || routages[0] || null;
  // En mode routage (destination active) : on exploite l'horizon de prévision
  // disponible dans meteo.json, mais borné par l'ETA le plus tard des modèles —
  // au-delà de l'arrivée, l'alerte locale ne sert plus (le bateau est à la
  // destination, couvert par sa position courante). Hors routage : fenêtre de 24 h.
  let fenetreHeures = FENETRE_HEURES;
  if (routagesActifs.length > 0) {
    let horizonHeures = Infinity;
    if (Array.isArray(meteo.hourly) && meteo.hourly.length > 0) {
      const dernier = new Date(meteo.hourly[meteo.hourly.length - 1].time + "Z");
      horizonHeures = (dernier.getTime() - maintenant.getTime()) / 3600000;
    }
    let etaMaxMs = null;
    for (const r of routagesActifs) {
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
  for (const r of routagesActifs) {
    const liste = Array.isArray(r.data.dangersRoute) ? r.data.dangersRoute : [];
    for (const d of liste) {
      dangersRoute.push(Object.assign({ modele: r.modele, typeRoute: r.evitement ? "evitement" : "classique" }, d));
    }
  }
  const echecsEvitement = routagesEvitement.filter((r) => r.data.active !== true);
  const active = risques.length > 0 || dangersRoute.length > 0 || echecsEvitement.length > 0;
  const donneesIncertaines = routagesIndisponibles || positionIncertaine || routagesActifs.some((r) => r.data.position_perimee === true);

  let ancienne = { active: false };
  if (fs.existsSync(alertesFile)) {
    try {
      ancienne = JSON.parse(fs.readFileSync(alertesFile, "utf-8"));
    } catch (e) {
      console.warn("alertes.json illisible, reparti de zéro.");
    }
  }

  let notificationActive = typeof ancienne.notificationActive === "boolean"
    ? ancienne.notificationActive
    : ancienne.active === true;
  let notificationEnvoyee = true;
  let notificationTentee = false;

  const coordonnees = position && typeof position.latitude === "number"
    ? position.latitude.toFixed(3) + ", " + position.longitude.toFixed(3)
    : "inconnue";

  if (active && !notificationActive && !donneesIncertaines) {
    notificationTentee = true;
    const modelesDangereux = [...new Set(dangersRoute.map(function(d) { return d.modele; }))];
    const sujetBase = risques.length > 0
      ? "⛔ Alerte météo dans les " + Math.round(fenetreHeures) + " h — position " + coordonnees
      : (echecsEvitement.length > 0 ? "⛔ Danger route / évitement impossible" : "⛔ Danger météo prévu sur la route") +
        (modelesDangereux.length > 0 ? " (modèles : " + modelesDangereux.join(", ") + ")" : "") +
        (routageRef && routageRef.data.destination && routageRef.data.destination.nom ? " vers " + routageRef.data.destination.nom : "");
    const sujet = sujetBase + (SECOURS_ACTIF ? " — secours NOAA GFS" : "");
    console.log("DANGER détecté" +
      (risques.length > 0 ? " dans les " + Math.round(fenetreHeures) + " h : " + risques.map(r => r.label).join(", ") : "") +
      (dangersRoute.length > 0 ? " sur la route : " + dangersRoute.map(d => d.label + " [" + d.modele + "]").join(", ") : "") +
      (echecsEvitement.length > 0 ? " ; évitement impossible : " + echecsEvitement.map(r => r.modele).join(", ") : ""));
    let html = "<h2>⛔ Alerte météo</h2>";
    if (risques.length > 0) {
      html += "<p>Au moins un seuil de danger est prévu dans les prochaines " + Math.round(fenetreHeures) + " h " +
        "autour de la position (" + coordonnees + ") :</p>" +
        "<ul>" + htmlRisques(risques) + "</ul>";
    }
    html += htmlDangersRoute(dangersRoute);
    html += htmlEvitement(routagesEvitement);
    if (dangersRoute.length > 0 || echecsEvitement.length > 0) {
      html += routagesActifs.map(function(r) {
        return htmlRoutage(r.data, r.modele + (r.evitement ? " — évitement" : " — classique"));
      }).join("");
    }
    html += "<p>Données : " + echapperHtml(texteSourceMeteo()) + ", " + echapperHtml(meteo.updatedAt || "") + ".</p>";
    notificationEnvoyee = await envoyerEmail(sujet, html);
  } else if (!active && notificationActive && !donneesIncertaines) {
    notificationTentee = true;
    console.log("Fin d'alerte : plus de danger prévu dans les " + Math.round(fenetreHeures) + " h.");
    notificationEnvoyee = await envoyerEmail(
      "✅ Fin d'alerte météo — position " + coordonnees + (SECOURS_ACTIF ? " — secours NOAA GFS" : ""),
      "<h2>✅ Fin d'alerte météo</h2><p>Plus aucun danger n'est prévu sur les routes ni dans les prochaines " +
      Math.round(fenetreHeures) + " h autour de la position (" + coordonnees + ").</p>" +
      (routagesEvitement.length > 0 ? "<p>Un routage d'évitement sûr est disponible.</p>" : "") +
      "<p>Données : " + echapperHtml(texteSourceMeteo()) + ".</p>"
    );
  } else if (donneesIncertaines) {
    console.log("Données indéterminées : aucune notification de danger ou de fin basée sur des données périmées ou indisponibles.");
  } else if (active) {
    console.log("Alerte déjà active, pas de nouvel e-mail. Risques : " +
      risques.map(r => r.label).concat(dangersRoute.map(d => d.label + " [" + d.modele + "] (route)"))
        .concat(echecsEvitement.map(r => "évitement impossible [" + r.modele + "]")).join(", "));
  } else {
    console.log("Aucun danger prévu dans les " + Math.round(fenetreHeures) + " h.");
  }

  if (notificationTentee && notificationEnvoyee) {
    notificationActive = active;
  }

  const out = {
    updatedAt: new Date().toISOString(),
    source_meteo: meteo.source || null,
    modele_actif: meteo.modele_actif || null,
    secours: meteo.secours || { actif: false },
    fenetreHeures: Math.round(fenetreHeures * 10) / 10,
    active: active,
    indetermine: donneesIncertaines,
    position_age_min: positionAgeMin,
    position_perimee: positionIncertaine,
    notificationActive: notificationActive,
    risques: risques,
    dangersRoute: dangersRoute,
    echecsEvitement: echecsEvitement.map(function(r) {
      return { modele: r.modele, erreur: r.data.erreur || "resultat_absent", message: r.data.message || null };
    }),
    routages: routages.concat(routagesEvitement).map(function(r) {
      return {
        modele: r.modele,
        type_route: r.evitement ? "evitement" : "classique",
        active: r.data.active === true,
        eta: r.data.eta || null,
        duree_h: r.data.duree_h,
        erreur: r.data.erreur || null
      };
    }),
    position: position ? { latitude: position.latitude, longitude: position.longitude } : null
  };
  fs.writeFileSync(alertesFile, JSON.stringify(out, null, 2));
  console.log("Fichier alertes.json mis à jour (active=" + active + ", notificationActive=" + notificationActive + ").");
  process.exit(notificationEnvoyee ? 0 : 1);
}

verifierAlertes().catch(function(error) {
  console.error("Erreur lors de la vérification des alertes :", error.message);
  process.exit(1);
});
