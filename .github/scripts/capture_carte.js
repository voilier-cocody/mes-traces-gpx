// Capture d'écran de la carte de routage (page publique gps-app) pour la joindre
// à l'e-mail d'alerte. Ne fait JAMAIS échouer le workflow : en cas de problème,
// on logue et on sort 0 (l'e-mail partira sans pièce jointe).
const path = require("path");
const fs = require("fs");

const SORTIE = path.join(__dirname, "../../capture-carte.png");
const URL_PAGE = "https://voilier-cocody.github.io/gps-app/routage.html";

(async () => {
  let chromium;
  try {
    chromium = require("playwright").chromium;
  } catch (e) {
    console.warn("playwright non installé : aucune capture.");
    process.exit(0);
  }
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(URL_PAGE, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForSelector(".leaflet-overlay-pane path", { timeout: 45000 });
    await page.waitForTimeout(3000);
    const carte = await page.$("#carte");
    await carte.screenshot({ path: SORTIE });
    console.log("Capture enregistrée : " + SORTIE + " (" + fs.statSync(SORTIE).size + " o)");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error("Capture impossible (e-mail envoyé sans pièce jointe) :", e.message);
  process.exit(0);
});
