const fs = require("fs");
const path = require("path");
const { parseTimeUtcMs, estDonneeFraiche, timesCouvrentInstant } = require("./fraicheur.js");

const positionFile = path.join(__dirname, "../../position.json");
const MODELE_METEO = process.env.MODELE_METEO || "";
const MODELE_MARIN = process.env.MODELE_MARIN || "";
const MODE_MER = process.env.MODE_MER === "total" ? "total" : "partitions";
const meteoFile = path.join(__dirname, MODELE_METEO ? `../../meteo-${MODELE_METEO}.json` : "../../meteo.json");

const FORECAST_DAYS = 7; // maximum de l'API marine Open-Meteo
const FORECAST_HOURS = FORECAST_DAYS * 24;

function round(value, digits) {
  if (typeof value !== "number" || Number.isNaN(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function lireJson(fichier) {
  try { return JSON.parse(fs.readFileSync(fichier, "utf-8")); } catch (e) { return null; }
}

function avecModele(url, modele) {
  return modele ? `${url}&models=${encodeURIComponent(modele)}` : url;
}

function cacheMeteoValide(data, position, maintenantMs = Date.now(), modeMer = MODE_MER) {
  if (!data || (data.mode_mer || "partitions") !== modeMer || data.latitude !== position.latitude || data.longitude !== position.longitude ||
    !Array.isArray(data.hourly) || data.hourly.length < 2 ||
    !data.hourly.every((h) => h && typeof h.time === "string")) return false;
  const timesMs = data.hourly.map((h) => parseTimeUtcMs(h.time));
  return estDonneeFraiche(data, maintenantMs) && timesCouvrentInstant(timesMs, maintenantMs);
}

const MAX_TENTATIVES = 6;

function calculerDelaiRetry(status, retryAfter, tentative) {
  const secondes = Number(retryAfter);
  if (retryAfter !== null && retryAfter !== "" && Number.isFinite(secondes)) {
    return Math.max(1000, secondes * 1000);
  }
  if (status === 429) return 60000;
  return Math.min(10000 * 2 ** Math.max(0, tentative - 1), 60000);
}

async function getJson(url, tentative = 1) {
  let response;
  try {
    response = await fetch(url);
  } catch (error) {
    if (tentative >= MAX_TENTATIVES) {
      throw new Error(`Erreur réseau après ${tentative} essais : ${error.message}`);
    }
    const attente = calculerDelaiRetry(null, null, tentative);
    console.warn(`Erreur réseau (${error.message}), nouvelle tentative dans ${attente / 1000} s (${tentative + 1}/${MAX_TENTATIVES})...`);
    await new Promise((r) => setTimeout(r, attente));
    return getJson(url, tentative + 1);
  }

  if ((response.status === 429 || response.status >= 500) && tentative < MAX_TENTATIVES) {
    const retryAfter = response.headers && typeof response.headers.get === "function"
      ? response.headers.get("retry-after")
      : null;
    const attente = calculerDelaiRetry(response.status, retryAfter, tentative);
    console.warn(`API ${response.status}, nouvelle tentative dans ${attente / 1000} s (${tentative + 1}/${MAX_TENTATIVES})...`);
    await new Promise((r) => setTimeout(r, attente));
    return getJson(url, tentative + 1);
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Erreur API (${response.status}) : ${url}${detail ? ` — ${detail.slice(0, 200)}` : ""}`);
  }
  return response.json();
}

async function getMeteo() {
  try {
    if (!fs.existsSync(positionFile)) throw new Error("position.json introuvable");
    const position = JSON.parse(fs.readFileSync(positionFile, "utf-8"));
    const latitude = position.latitude;
    const longitude = position.longitude;
    if (typeof latitude !== "number" || typeof longitude !== "number") {
      throw new Error("position.json ne contient pas de coordonnées valides");
    }

    const cache = lireJson(meteoFile);
    if (cacheMeteoValide(cache, { latitude, longitude })) {
      console.log(`Météo en cache fraîche (${cache.runId || "run inconnu"}, maj ${cache.updatedAt}) : appel Open-Meteo évité.`);
      return;
    }

    const common = `latitude=${latitude}&longitude=${longitude}&timezone=UTC&forecast_days=${FORECAST_DAYS}`;

    const forecast = await getJson(avecModele(
      `https://api.open-meteo.com/v1/forecast?${common}` +
      `&current=wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
      `&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
      `&wind_speed_unit=kn`,
      MODELE_METEO
    ));

    const total = MODE_MER === "total";
    const variablesCurrent = total
      ? "wave_height,wave_direction,wave_period"
      : "wind_wave_height,wind_wave_direction,wind_wave_period,swell_wave_height,swell_wave_direction,swell_wave_period,sea_surface_temperature";
    const variablesHourly = total
      ? "wave_height,wave_period"
      : "wind_wave_height,wind_wave_period,swell_wave_height,swell_wave_period";
    const champHauteur = total ? "wave_height" : "wind_wave_height";
    const champDirection = total ? "wave_direction" : "wind_wave_direction";
    const champPeriode = total ? "wave_period" : "wind_wave_period";
    const marine = await getJson(avecModele(
      `https://marine-api.open-meteo.com/v1/marine?${common}` +
      `&current=${variablesCurrent}` +
      `&hourly=${variablesHourly}`,
      MODELE_MARIN
    ));

    const current = {
      time: forecast.current.time,
      wind_speed_kn: round(forecast.current.wind_speed_10m, 1),
      wind_direction: round(forecast.current.wind_direction_10m, 0),
      wind_gusts_kn: round(forecast.current.wind_gusts_10m, 1),
      wave_height_m: round(marine.current[champHauteur], 2),
      wave_direction: round(marine.current[champDirection], 0),
      wave_period_s: round(marine.current[champPeriode], 1),
      swell_height_m: total ? null : round(marine.current.swell_wave_height, 2),
      swell_direction: total ? null : round(marine.current.swell_wave_direction, 0),
      swell_period_s: total ? null : round(marine.current.swell_wave_period, 1),
      sea_surface_temperature_c: total ? null : round(marine.current.sea_surface_temperature, 1),
    };

    const hourly = [];
    const hours = Math.min(FORECAST_HOURS, forecast.hourly.time.length, marine.hourly.time.length);
    for (let i = 0; i < hours; i++) {
      hourly.push({
        time: forecast.hourly.time[i],
        wind_speed_kn: round(forecast.hourly.wind_speed_10m[i], 1),
        wind_direction: round(forecast.hourly.wind_direction_10m[i], 0),
        wind_gusts_kn: round(forecast.hourly.wind_gusts_10m[i], 1),
        wave_height_m: round(marine.hourly[champHauteur][i], 2),
        wave_period_s: round(marine.hourly[champPeriode]?.[i], 1),
        swell_height_m: total ? null : round(marine.hourly.swell_wave_height[i], 2),
        swell_period_s: total ? null : round(marine.hourly.swell_wave_period?.[i], 1),
      });
    }

    const out = {
      latitude,
      longitude,
      updatedAt: new Date().toISOString(),
      runId: process.env.GITHUB_RUN_ID || null,
      source: MODELE_METEO ? `Open-Meteo ${MODELE_METEO}` : "Open-Meteo",
      ...(MODELE_METEO ? { modeleMeteo: MODELE_METEO, modeles_disponibles: [MODELE_METEO] } : {}),
      ...(MODELE_MARIN ? { modeleMarin: MODELE_MARIN } : {}),
      ...(total ? { mode_mer: "total" } : {}),
      current,
      hourly,
    };

    fs.writeFileSync(meteoFile, JSON.stringify(out, null, 2));
    console.log(`Fichier ${path.basename(meteoFile)} mis à jour pour (${latitude}, ${longitude}) !`);
  } catch (error) {
    console.error("Impossible de récupérer la météo :", error.message);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  getMeteo();
}

module.exports = { calculerDelaiRetry, getJson, getMeteo, cacheMeteoValide, avecModele, MAX_TENTATIVES };
