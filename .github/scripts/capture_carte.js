// Captures d'écran de la carte de routage (page publique gps-app) à joindre à
// l'e-mail d'alerte : une en mode "Vent" (barbules), une en mode "État de la mer"
// (flèches houle + mer du vent, via le radio bouton de la page). Ne fait JAMAIS
// échouer le workflow : en cas de problème, on logue et on sort 0 (l'e-mail partira
// sans pièce jointe, ou avec seulement les captures réussies).
const path = require("path");
const fs = require("fs");

const SORTIE_VENT = path.join(__dirname, "../../capture-carte-vent.png");
const SORTIE_MER = path.join(__dirname, "../../capture-carte-mer.png");
const URL_PAGE = "https://voilier-cocody.github.io/gps-app/routage.html";

async function captureMode(carte, fichier) {
  try {
    await carte.screenshot({ path: fichier });
    console.log("Capture enregistrée : " + fichier + " (" + fs.statSync(fichier).size + " o)");
  } catch (e) {
    console.warn("Capture " + path.basename(fichier) + " impossible :", e.message);
  }
}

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

    // Mode Vent (barbules) : affichage par défaut de la page
    await captureMode(carte, SORTIE_VENT);

    // Mode État de la mer : on clique sur le radio bouton correspondant
    const radioMer = await page.$('input[name="affichage-mer"][value="mer"]');
    if (radioMer) {
      await radioMer.click();
      await page.waitForTimeout(1500);
      await captureMode(carte, SORTIE_MER);
    } else {
      console.warn("Radio 'mer' introuvable : seule la capture vent sera jointe.");
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error("Capture impossible (e-mail envoyé sans pièce jointe) :", e.message);
  process.exit(0);
});
