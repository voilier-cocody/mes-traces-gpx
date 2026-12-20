const AGE_MAX_DONNEES_MS = 6 * 60 * 60 * 1000;

function parseTimeUtcMs(t) {
  const s = String(t);
  return Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + "Z");
}

function estDonneeFraiche(data, maintenantMs = Date.now(), runId = "") {
  if (!data || typeof data.updatedAt !== "string") return false;
  const updatedMs = Date.parse(data.updatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  const ageMs = maintenantMs - updatedMs;
  return ageMs >= -300000 && ageMs <= AGE_MAX_DONNEES_MS && (!runId || data.runId === runId);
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
  parseTimeUtcMs,
  estDonneeFraiche,
  timesCouvrentInstant,
};
