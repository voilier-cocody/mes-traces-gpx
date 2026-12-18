const fs = require("fs");
const path = require("path");

const key = process.env.VESSELAPI_KEY;
const mmsi = process.env.MMSI;
const fileName = path.join(__dirname, "../../position.json");

function parseDateAIS(rawTimestamp) {
  if (rawTimestamp === undefined || rawTimestamp === null || rawTimestamp === "") {
    throw new Error("Position AIS sans horodatage");
  }

  let value = rawTimestamp;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    value = Number(value);
  }
  if (typeof value === "number" && String(value).length === 10) {
    value *= 1000;
  }

  const parsedDate = new Date(value);
  if (!Number.isFinite(parsedDate.getTime())) {
    throw new Error("Horodatage AIS invalide");
  }
  return parsedDate.toISOString();
}

function normaliserPosition(p) {
  const source = p || {};
  const latitude = source.latitude ?? source.lat;
  const longitude = source.longitude ?? source.lon;

  if (typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    throw new Error("Latitude AIS invalide");
  }
  if (typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("Longitude AIS invalide");
  }

  return {
    latitude,
    longitude,
    date: parseDateAIS(source.timestamp || source.date || source.receivedAt),
    sog: source.speed ?? source.sog ?? null,
    cog: source.course ?? source.cog ?? null,
    source: "AIS",
  };
}

async function getLatestPosition() {
  const response = await fetch(`https://api.vesselapi.com/v1/vessel/${mmsi}/position?filter.idType=mmsi`, {
    headers: { Authorization: `Bearer ${key}` },
  });

  if (!response.ok) {
    throw new Error(`Erreur API: ${response.status}`);
  }

  const data = await response.json();
  const out = normaliserPosition(data.vesselPosition || data);
  const newDateObj = new Date(out.date);
  let shouldUpdate = true;

  if (fs.existsSync(fileName)) {
    try {
      const oldData = JSON.parse(fs.readFileSync(fileName, "utf-8"));
      if (oldData && oldData.date) {
        const oldDateObj = new Date(oldData.date);
        if (Number.isFinite(oldDateObj.getTime()) && newDateObj <= oldDateObj) {
          console.log(`Pas de mise à jour nécessaire. Date API (${out.date}) antérieure ou égale à la date enregistrée (${oldData.date}).`);
          shouldUpdate = false;
        }
      }
    } catch (parseError) {
      console.warn("Attention : Impossible de lire ou parser l'ancien JSON. Le fichier sera écrasé.", parseError.message);
    }
  }

  if (shouldUpdate) {
    fs.writeFileSync(fileName, JSON.stringify(out, null, 2));
    console.log("Fichier position.json mis à jour avec succès !");
  }
  return out;
}

async function main() {
  if (!key || !mmsi) {
    throw new Error("Variables manquantes.");
  }
  await getLatestPosition();
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Impossible de récupérer la position :", error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseDateAIS, normaliserPosition, getLatestPosition };
