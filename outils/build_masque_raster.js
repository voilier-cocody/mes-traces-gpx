// Construit routage/masque-terre.json : grille rasterisée des terres à partir
// d'un GeoJSON de côtes Natural Earth 10m (ne_10m_land.geojson).
//   node outils/build_masque_raster.js /chemin/ne_10m_land.geojson routage/masque-terre.json
// Source : https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_land.geojson
// Le routage lit ensuite une simple cellule par point : coût O(1), pas de géométrie.
const fs = require("fs");
const path = require("path");

const SRC = process.argv[2] || "/tmp/ne_10m_land.geojson";
const DEST = process.argv[3] || path.join(__dirname, "../routage/masque-terre.json");

// Région embarquée : Atlantique Est + Europe + Méditerranée + Nord-Afrique
const MINLON = -35, MAXLON = 55, MINLAT = -15, MAXLAT = 75;
const RES = 0.05; // ~3 mn en latitude, ~2,3 mn à 40°N

const nLon = Math.round((MAXLON - MINLON) / RES);
const nLat = Math.round((MAXLAT - MINLAT) / RES);
const grid = new Uint8Array(nLat * nLon);

const data = JSON.parse(fs.readFileSync(SRC, "utf-8"));

// Remplissage par lignes de balayage (scanline, règle pair-impair, trous gérés)
const crossings = new Map(); // ligne -> [x...]
let nbAretes = 0;
for (const f of data.features) {
  const g = f.geometry;
  if (!g) continue;
  const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
  for (const rings of polys) {
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[j][0], yi = ring[j][1];
        const xj = ring[i][0], yj = ring[i][1];
        if (Math.abs(xi - xj) > 180) continue; // arête fantôme de l'antiméridien
        if (yi === yj) continue;
        const y0 = Math.min(yi, yj), y1 = Math.max(yi, yj);
        const i0 = Math.max(0, Math.floor((y0 - MINLAT) / RES));
        const i1 = Math.min(nLat - 1, Math.floor((y1 - MINLAT) / RES));
        for (let row = i0; row <= i1; row++) {
          const y = MINLAT + (row + 0.5) * RES;
          if ((yi > y) === (yj > y)) continue;
          const x = xi + ((xj - xi) * (y - yi)) / (yj - yi);
          if (x < MINLON || x > MAXLON) continue;
          let arr = crossings.get(row);
          if (!arr) { arr = []; crossings.set(row, arr); }
          arr.push(x);
          nbAretes++;
        }
      }
    }
  }
}
for (const [row, xs] of crossings) {
  xs.sort((a, b) => a - b);
  for (let k = 0; k + 1 < xs.length; k += 2) {
    const j0 = Math.max(0, Math.ceil((xs[k] - MINLON) / RES - 0.5));
    const j1 = Math.min(nLon - 1, Math.floor((xs[k + 1] - MINLON) / RES - 0.5));
    for (let j = j0; j <= j1; j++) grid[row * nLon + j] = 1;
  }
}

// Encodage RLE plat (commence par une série de mer = 0)
const runs = [];
let cur = grid[0], count = 0;
for (let i = 0; i < grid.length; i++) {
  if (grid[i] === cur) { count++; }
  else { runs.push(count); cur = grid[i]; count = 1; }
}
runs.push(count);

const out = {
  updatedAt: new Date().toISOString(),
  source: "Natural Earth 10m land (ne_10m_land.geojson), rasterisé par outils/build_masque_raster.js",
  minLat: MINLAT, maxLat: MAXLAT, minLon: MINLON, maxLon: MAXLON,
  resDeg: RES, nLat: nLat, nLon: nLon,
  runs: runs
};
fs.mkdirSync(path.dirname(DEST), { recursive: true });
fs.writeFileSync(DEST, JSON.stringify(out));
const nbTerre = grid.reduce((a, b) => a + b, 0);
console.log(`raster ${nLat}x${nLon} (${RES}°), ${nbAretes} intersections d'arêtes, cellules terre: ${nbTerre}`);
console.log(`fichier: ${(fs.statSync(DEST).size / 1024).toFixed(0)} ko, ${runs.length} runs RLE`);
