/**
 * DESCARGA DE DATOS HISTÓRICOS REALES (football-data.co.uk)
 * Resultados, tiros, tiros al arco, córners, rojas y CUOTAS REALES de Bet365 y Pinnacle
 * (apertura y cierre) para las 5 grandes ligas europeas.
 */
const fs = require('fs');
const path = require('path');

const LIGAS = { E0: 'Premier League', SP1: 'LaLiga', I1: 'Serie A', D1: 'Bundesliga', F1: 'Ligue 1' };
const TEMPORADAS = ['1920', '2021', '2122', '2223', '2324', '2425', '2526', '2627'];
const DIR = path.join(__dirname, 'datos');

(async () => {
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
    let ok = 0, fallos = 0;
    for (const t of TEMPORADAS) {
        for (const l of Object.keys(LIGAS)) {
            const url = `https://www.football-data.co.uk/mmz4281/${t}/${l}.csv`;
            const destino = path.join(DIR, `${l}_${t}.csv`);
            try {
                const res = await fetch(url);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const txt = await res.text();
                fs.writeFileSync(destino, txt, 'utf8');
                const filas = txt.trim().split(/\r?\n/).length - 1;
                console.log(`✅ ${l} ${t}: ${filas} partidos`);
                ok++;
            } catch (e) {
                console.log(`❌ ${l} ${t}: ${e.message}`);
                fallos++;
            }
        }
    }
    console.log(`\nDescargados: ${ok} | Fallidos: ${fallos}`);
})();
