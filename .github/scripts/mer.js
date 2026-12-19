const fs = require("fs");
const path = require("path");

const REPO = path.join(__dirname, "../../");
const positionFile = path.join(REPO, "position.json");
const destinationFile = path.join(REPO, "destination.json");
const merFile = path.join(REPO, "mer.json");

const FORECAST_DAYS = 7; // maximum de l'API marine Open-Meteo
const ECHANTILLONS = 25;
const RAYON_TERRE_MN = 3440.065;

function lireJson(f) {
  try { return JSON.parse(fs.readFileSync(f, "utf-8")); } catch (e) { return null; }
}

function toRad(d) { return d * Math.PI / 180; }
function toDeg(r) { return r * 180 / Math.PI; }

function pointRoute(depart, arrivee, f) {
  const lat1 = toRad(depart.latitude), lon1 = toRad(depart.longitude);
  const lat2 = toRad(arrivee.latitude), lon2 = toRad(arrivee.longitude);
  const d = 2 * Math.asin(Math.sqrt(
    Math.sin((lat2 - lat1) / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2
  ));
  if (d === 0) return { latitude: depart.latitude, longitude: depart.longitude };
  const A = Math.sin((1 - f) * d) / Math.sin(d);
  const B = Math.sin(f * d) / Math.sin(d);
  const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
  const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
  const z = A * Math.sin(lat1) + B * Math.sin(lat2);
  return { latitude: toDeg(Math.atan2(z, Math.sqrt(x * x + y * y))), longitude: toDeg(Math.atan2(y, x)) };
}

async function getJson(url, tentative) {
  tentative = tentative || 1;
  const response = await fetch(url);
  if ((response.status === 429 || response.status >= 500) && tentative < 6) {
    const attente = tentative * 10000;
    console.warn(`API ${response.status}, nouvelle tentative dans ${attente / 1000} s...`);
    await new Promise(function(r) { setTimeout(r, attente); });
    return getJson(url, tentative + 1);
  }
  if (!response.ok) {
    throw new Error(`Erreur API (${response.status}) : ${url.slice(0, 120)}...`);
  }
  return response.json();
}

async function main() {
  const position = lireJson(positionFile);
  const destination = lireJson(destinationFile);
  if (!position || typeof position.latitude !== "number" || typeof position.longitude !== "number") {
    console.error("Erreur : position.json invalide.");
    process.exit(1);
  }
  const depart = { latitude: position.latitude, longitude: position.longitude };
  const arrivee = destination && destination.active === true &&
    typeof destination.latitude === "number" && typeof destination.longitude === "number"
    ? { latitude: destination.latitude, longitude: destination.longitude }
    : depart;

  const points = [];
  for (let k = 0; k < ECHANTILLONS; k++) {
    points.push(pointRoute(depart, arrivee, k / (ECHANTILLONS - 1)));
  }
  const lats = points.map(function(p) { return p.latitude.toFixed(4); }).join(",");
  const lons = points.map(function(p) { return p.longitude.toFixed(4); }).join(",");
  const url = `https://marine-api.open-meteo.com/v1/marine?latitude=${lats}&longitude=${lons}` +
    `&timezone=UTC&forecast_days=${FORECAST_DAYS}` +
    `&hourly=wind_wave_height,wind_wave_direction,swell_wave_height,swell_wave_direction`;
  console.log(`Mer le long de la route (${ECHANTILLONS} points, ${FORECAST_DAYS} j, appel marine sans models)...`);
  const rep = await getJson(url);
  if (rep && rep.error) throw new Error("API marine : " + (rep.reason || "erreur inconnue"));
  const parPoint = Array.isArray(rep) ? rep : [rep];
  if (!parPoint[0] || !parPoint[0].hourly || !Array.isArray(parPoint[0].hourly.time)) {
    throw new Error("Réponse API marine sans prévisions horaires");
  }
  const times = parPoint[0].hourly.time;
  const vars = ["wind_wave_height", "wind_wave_direction", "swell_wave_height", "swell_wave_direction"];
  const donnees = {};
  for (const v of vars) {
    donnees[v] = parPoint.map(function(p) { return p.hourly ? p.hourly[v] : null; });
  }
  const payload = {
    updatedAt: new Date().toISOString(),
    runId: process.env.GITHUB_RUN_ID || null,
    source: "Open-Meteo marine (sans models, modèle par défaut)",
    depuis: depart,
    destination: arrivee,
    points: points,
    times: times,
    ...donnees,
  };
  fs.writeFileSync(merFile, JSON.stringify(payload));
  console.log(`mer.json écrit : ${times.length} heures x ${points.length} points (${Math.round(fs.statSync(merFile).size / 1024)} Ko).`);
}

main().catch(function(e) {
  console.error("Erreur mer.js :", e.message);
  process.exit(1);
});
