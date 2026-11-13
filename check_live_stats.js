const LIGAS = ['eng.1', 'esp.1', 'ita.1', 'ger.1', 'fra.1'];

async function checkLive() {
    for (const liga of LIGAS) {
        const url = `https://site.api.espn.com/apis/site/v2/sports/soccer/${liga}/scoreboard`;
        const res = await fetch(url);
        const data = await res.json();
        for (const ev of data.events || []) {
            if (ev.status?.type?.state === 'in') {
                console.log(`\nLIVE MATCH: ${ev.name} (${liga}) - ${ev.status?.type?.detail}`);
                const sumUrl = `https://site.api.espn.com/apis/site/v2/sports/soccer/${liga}/summary?event=${ev.id}`;
                const sRes = await fetch(sumUrl);
                const sData = await sRes.json();
                const box = sData.boxscore?.teams || [];
                box.forEach(t => {
                    const stats = {};
                    t.statistics?.forEach(s => stats[s.name] = s.displayValue);
                    console.log(` - ${t.team.displayName}: Remates: ${stats.totalShots || 0}, Al Arco: ${stats.shotsOnTarget || 0}, Corners: ${stats.wonCorners || 0}, Atajadas: ${stats.saves || 0}, Posesion: ${stats.possessionPct || 0}%`);
                });
            }
        }
    }
}
checkLive();
