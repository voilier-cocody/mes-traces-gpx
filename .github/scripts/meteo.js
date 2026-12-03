const fs = require("fs");
const path = require("path");

const positionFile = path.join(__dirname, "../../position.json");
const meteoFile = path.join(__dirname, "../../meteo.json");
const routageFile = path.join(__dirname, "../../routage.json");
const destinationFile = path.join(__dirname, "../../destination.json");

const FORECAST_DAYS = 3;
const FORECAST_HOURS = FORECAST_DAYS * 24;
const RAYON_TERRE_MN = 3440.065;
const VITESSE_ESTIMEE_DEFAUT_ND = 5;

if (!fs.existsSync(positionFile)) {
  console.error("Erreur : position.json introuvable.");
  process.exit(1);
}

const position = JSON.parse(fs.readFileSync(positionFile, "utf-8"));
const latitude = position.latitude;
const longitude = position.longitude;

if (typeof latitude !== "number" || typeof longitude !== "number") {
  console.error("Erreur : position.json ne contient pas de coordonnées valides.");
  process.exit(1);
}

function round(value, digits) {
  if (typeof value !== "number" || Number.isNaN(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Erreur API (${response.status}) : ${url}`);
  }
  return response.json();
}

// --- ROUTAGE VERS LE WAYPOINT D'ARRIVÉE ---
// destination.json est édité à la main au début de chaque bord. Le waypoint
// n'est jamais affiché sur la carte : il sert uniquement au calcul de routage
// (routage.json) et aux e-mails d'alerte.
function lireDestination() {
  if (!fs.existsSync(destinationFile)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(destinationFile, "utf-8"));
    if (!d || d.active !== true) return null;
    if (typeof d.latitude !== "number" || typeof d.longitude !== "number") return null;
    return d;
  } catch (e) {
    console.warn("destination.json illisible, routage ignoré.");
    return null;
  }
}

function distanceMn(lat1, lon1, lat2, lon2) {
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * RAYON_TERRE_MN * Math.asin(Math.sqrt(a));
}

function capDeg(lat1, lon1, lat2, lon2) {
  const toRad = d => d * Math.PI / 180;
  const toDeg = r => r * 180 / Math.PI;
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(toRad(lat2));
  const x = Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLon);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

async function ecrireRoutage(lat, lon) {
  const destination = lireDestination();
  if (!destination) {
    fs.writeFileSync(routageFile, JSON.stringify({
      updatedAt: new Date().toISOString(),
      active: false
    }, null, 2));
    console.log("Aucun waypoint d'arrivée actif : routage.json marqué inactif.");
    return;
  }

  const common = `latitude=${destination.latitude}&longitude=${destination.longitude}&timezone=UTC&forecast_days=${FORECAST_DAYS}`;
  const forecast = await getJson(
    `https://api.open-meteo.com/v1/forecast?${common}` +
    `&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kn`
  );
  const marine = await getJson(
    `https://marine-api.open-meteo.com/v1/marine?${common}` +
    `&hourly=wind_wave_height,swell_wave_height`
  );

  const distance = distanceMn(lat, lon, destination.latitude, destination.longitude);
  const cap = capDeg(lat, lon, destination.latitude, destination.longitude);
  const vitesse = typeof destination.vitesseEstimee_nd === "number" && destination.vitesseEstimee_nd > 0
    ? destination.vitesseEstimee_nd
    : VITESSE_ESTIMEE_DEFAUT_ND;
  const maintenant = new Date();
  const eta = new Date(maintenant.getTime() + (distance / vitesse) * 3600 * 1000);

  // Prévision horaire au waypoint la plus proche de l'ETA
  let previsionArrivee = null;
  let ecartMin = Infinity;
  const hours = Math.min(FORECAST_HOURS, forecast.hourly.time.length, marine.hourly.time.length);
  for (let i = 0; i < hours; i++) {
    const t = new Date(forecast.hourly.time[i] + "Z");
    const ecart = Math.abs(t.getTime() - eta.getTime());
    if (ecart < ecartMin) {
      ecartMin = ecart;
      previsionArrivee = {
        time: forecast.hourly.time[i],
        wind_speed_kn: round(forecast.hourly.wind_speed_10m[i], 1),
        wind_direction: round(forecast.hourly.wind_direction_10m[i], 0),
        wind_gusts_kn: round(forecast.hourly.wind_gusts_10m[i], 1),
        wave_height_m: round(marine.hourly.wind_wave_height[i], 2),
        swell_height_m: round(marine.hourly.swell_wave_height[i], 2)
      };
    }
  }

  const dernierHorizon = hours > 0 ? new Date(forecast.hourly.time[hours - 1] + "Z") : null;

  const out = {
    updatedAt: maintenant.toISOString(),
    active: true,
    destination: {
      nom: typeof destination.nom === "string" ? destination.nom : null,
      latitude: destination.latitude,
      longitude: destination.longitude,
      rayonArrivee_mn: typeof destination.rayonArrivee_mn === "number" ? destination.rayonArrivee_mn : null
    },
    depuis: { latitude: lat, longitude: lon },
    distance_mn: round(distance, 1),
    cap_deg: round(cap, 0),
    vitesse_estimee_nd: vitesse,
    eta: eta.toISOString(),
    eta_dans_prevision: dernierHorizon ? eta <= dernierHorizon : false,
    previsionArrivee: previsionArrivee
  };

  fs.writeFileSync(routageFile, JSON.stringify(out, null, 2));
  console.log(`Routage vers ${out.destination.nom || "waypoint"} : ${out.distance_mn} mn, cap ${out.cap_deg}°, ETA ${out.eta}`);
}

async function getMeteo() {
  try {
    const common = `latitude=${latitude}&longitude=${longitude}&timezone=UTC&forecast_days=${FORECAST_DAYS}`;

    const forecast = await getJson(
      `https://api.open-meteo.com/v1/forecast?${common}` +
      `&current=wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
      `&hourly=wind_speed_10m,wind_direction_10m,wind_gusts_10m` +
      `&wind_speed_unit=kn`
    );

    const marine = await getJson(
      `https://marine-api.open-meteo.com/v1/marine?${common}` +
      `&current=wind_wave_height,wind_wave_direction,swell_wave_height,swell_wave_direction,sea_surface_temperature` +
      `&hourly=wind_wave_height,swell_wave_height`
    );

    const current = {
      time: forecast.current.time,
      wind_speed_kn: round(forecast.current.wind_speed_10m, 1),
      wind_direction: round(forecast.current.wind_direction_10m, 0),
      wind_gusts_kn: round(forecast.current.wind_gusts_10m, 1),
      wave_height_m: round(marine.current.wind_wave_height, 2),
      wave_direction: round(marine.current.wind_wave_direction, 0),
      swell_height_m: round(marine.current.swell_wave_height, 2),
      swell_direction: round(marine.current.swell_wave_direction, 0),
      sea_surface_temperature_c: round(marine.current.sea_surface_temperature, 1),
    };

    const hourly = [];
    const hours = Math.min(FORECAST_HOURS, forecast.hourly.time.length, marine.hourly.time.length);
    for (let i = 0; i < hours; i++) {
      hourly.push({
        time: forecast.hourly.time[i],
        wind_speed_kn: round(forecast.hourly.wind_speed_10m[i], 1),
        wind_direction: round(forecast.hourly.wind_direction_10m[i], 0),
        wind_gusts_kn: round(forecast.hourly.wind_gusts_10m[i], 1),
        wave_height_m: round(marine.hourly.wind_wave_height[i], 2),
        swell_height_m: round(marine.hourly.swell_wave_height[i], 2),
      });
    }

    const out = {
      latitude,
      longitude,
      updatedAt: new Date().toISOString(),
      source: "Open-Meteo",
      current,
      hourly,
    };

    fs.writeFileSync(meteoFile, JSON.stringify(out, null, 2));
    console.log(`Fichier meteo.json mis à jour pour (${latitude}, ${longitude}) !`);

    // Un échec du routage ne doit pas faire échouer toute la mise à jour météo
    try {
      await ecrireRoutage(latitude, longitude);
    } catch (error) {
      console.error("Routage non calculé :", error.message);
    }
    process.exit(0);
  } catch (error) {
    console.error("Impossible de récupérer la météo :", error.message);
    process.exit(1);
  }
}

getMeteo();
