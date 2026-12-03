const fs = require("fs");
const path = require("path");

const positionFile = path.join(__dirname, "../../position.json");
const meteoFile = path.join(__dirname, "../../meteo.json");

const FORECAST_DAYS = 7; // maximum de l'API marine Open-Meteo
const FORECAST_HOURS = FORECAST_DAYS * 24;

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
    process.exit(0);
  } catch (error) {
    console.error("Impossible de récupérer la météo :", error.message);
    process.exit(1);
  }
}

getMeteo();
