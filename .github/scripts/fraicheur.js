const AGE_MAX_DONNEES_MS = 6 * 60 * 60 * 1000;
const AGE_MAX_CYCLE_NOAA_MS = 12 * 60 * 60 * 1000;

function parseTimeUtcMs(t) {
  const s = String(t);
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + "Z");
}

function estDonneeFraiche(data, maintenantMs = Date.now(), runId = "") {
  if (!data || typeof data.updatedAt !== "string" || (runId && data.runId !== runId)) return false;
  if (typeof data.source === "string" && data.source.startsWith("NOAA NOMADS")) {
    if (typeof data.cycle_debut !== "string") return false;
    const cycleMs = Date.parse(data.cycle_debut);
    const ageCycleMs = maintenantMs - cycleMs;
    return Number.isFinite(cycleMs) && ageCycleMs >= -300000 && ageCycleMs <= AGE_MAX_CYCLE_NOAA_MS;
  }
  const updatedMs = Date.parse(data.updatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  const ageMs = maintenantMs - updatedMs;
  return ageMs >= -300000 && ageMs <= AGE_MAX_DONNEES_MS;
}

function timesCouvrentInstant(timesMs, maintenantMs) {
  if (!Array.isArray(timesMs) || timesMs.length < 2 || !timesMs.every((t) => Number.isFinite(t))) return false;
  for (let i = 1; i < timesMs.length; i++) {
    if (timesMs[i] <= timesMs[i - 1]) return false;
  }
  return timesMs[0] <= maintenantMs && timesMs[timesMs.length - 1] >= maintenantMs;
}

module.exports = {
  AGE_MAX_DONNEES_MS,
  AGE_MAX_CYCLE_NOAA_MS,
  parseTimeUtcMs,
  estDonneeFraiche,
  timesCouvrentInstant,
};
