'use strict';

/**
 * INSPECCIÓN DEL PROVEEDOR 5DollarFootballAPI — scripts/inspect_bookmakers.js
 * ==========================================================================
 * Auditoría técnica de solo-lectura contra api.5dollarfootballapi.com/v1.
 * NO toca el cliente de producción (ia/vivo/five_dollar_cliente.js).
 *
 * Presupuesto: 9 requests (tope del plan Pro: 10/min) espaciados ~7s:
 *   1 GET /fixtures?page=1  +  7 GET /fixtures/{id}/odds  +  1 re-check de cadencia
 *
 * Reporta:
 *   - Estructura del fixture (claves reales), ligas y estados que trae el feed
 *   - Bookmakers EXACTOS por partido (slug + nombre) y cobertura en la muestra
 *   - Clasificación sharp vs blanda
 *   - Mercados por bookmaker (claves reales de bm.odds) y fases (opening/closing/inplay)
 *   - Latencia por request y headers de rate-limit
 *   - Evidencia de cadencia de actualización (re-fetch del primer partido)
 */

const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://api.5dollarfootballapi.com/v1';
const SLEEP_ENTRE_ODDS = 7000;

function obtenerApiKey() {
    const env = String(process.env.FIVE_DOLLAR_API_KEY || '').trim();
    if (env) return env;
    try {
        const raw = fs.readFileSync(path.resolve(__dirname, '..', '.env'), 'utf8');
        const m = raw.match(/^\s*FIVE_DOLLAR_API_KEY\s*=\s*([^\r\n#]+)/m);
        if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
    } catch (_) {}
    return '';
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(endpoint, key) {
    const t0 = Date.now();
    let res;
    try {
        res = await fetch(`${BASE_URL}${endpoint}`, {
            headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(12000)
        });
    } catch (e) {
        return { status: 0, ms: Date.now() - t0, hdrs: {}, json: null, error: String(e?.message || e) };
    }
    const ms = Date.now() - t0;
    const hdrs = {};
    for (const [k, v] of res.headers) {
        if (/rate|limit|quota|retry|remaining|reset/i.test(k)) hdrs[k] = v;
    }
    let json = null;
    try { json = await res.json(); } catch (_) {}
    return { status: res.status, ms, hdrs, json, ok: res.ok && json?.success === 1 };
}

function valor(obj, claves) {
    for (const c of claves) {
        const partes = c.split('.');
        let v = obj;
        for (const p of partes) {
            if (v == null) break;
            v = v[p];
        }
        if (v !== null && v !== undefined && v !== '') return v;
    }
    return null;
}

function buscarTs(obj, ruta, out) {
    if (!obj || typeof obj !== 'object' || out.length > 6) return;
    for (const [k, v] of Object.entries(obj)) {
        if (/update|modified|created|timestamp/i.test(k) && (typeof v === 'string' || typeof v === 'number')) {
            out.push(`${ruta}${k}=${v}`);
        } else if (typeof v === 'object') {
            buscarTs(v, `${ruta}${k}.`, out);
        }
    }
}

function clasificarBookmaker(slug) {
    const s = String(slug || '').toLowerCase();
    const sharp = ['pinnacle', 'betfair', 'sbobet', 'circa', 'matchbook', 'smarkets', 'paddypower_exchange'];
    const blandas = ['bet365', 'betsson', '1xbet', 'betway', 'bwin', 'betano', 'williamhill', 'william_hill',
        'unibet', 'marathonbet', 'ladbrokes', 'coral', 'skybet', 'veikkaus', 'nordslot', 'betflag',
        'goldbet', 'lottomatica', 'betclic', 'winamax', 'comeon', ' LeoVegas'.trim().toLowerCase(), 'leovegas',
        'norsk_tipping', 'fortuna', 'tipico', 'interwetten', 'paf', 'snai', 'eurobet'];
    if (sharp.some(x => s.includes(x))) return 'SHARP';
    if (blandas.some(x => s.includes(x))) return 'BLANDA';
    return 'otra';
}

async function main() {
    const key = obtenerApiKey();
    if (!key) {
        console.error('FIVE_DOLLAR_API_KEY no encontrada (env ni .env). Abortando.');
        process.exit(1);
    }
    console.log('=== INSPECCIÓN 5DollarFootballAPI (' + new Date().toISOString() + ') ===\n');

    // -------- 1) Lista de fixtures (páginas 1-3: la página 1 trae sobre todo finalizados)
    const fixtures = [];
    let rateHeaders = {};
    for (let page = 1; page <= 3; page++) {
        const r = await api(`/fixtures?per_page=100&page=${page}`, key);
        if (page === 1) rateHeaders = r.hdrs;
        console.log(`GET /fixtures?per_page=100&page=${page} -> HTTP ${r.status} · ${r.ms} ms${Object.keys(r.hdrs).length ? ' · headers: ' + JSON.stringify(r.hdrs) : ''}`);
        if (!r.ok || !Array.isArray(r.json?.data)) break;
        fixtures.push(...r.json.data);
        if (!r.json.pagination?.has_more) break;
        await sleep(7000);
    }
    if (!fixtures.length) {
        console.log('Sin lista de fixtures usable.');
        return;
    }
    const primera = fixtures[0] || {};
    console.log(`\nFixtures cargados: ${fixtures.length}`);
    console.log(`Claves del fixture (reales): ${Object.keys(primera).join(', ')}`);
    if (primera.teams) console.log(`Claves de teams: ${Object.keys(primera.teams).join(', ')} · ejemplo: ${JSON.stringify(primera.teams).slice(0, 140)}`);

    const ligaDe = f => String(valor(f, ['league.name', 'league_name', 'league', 'competition']) || '?');
    const eqLocal = f => String(valor(f, ['teams.home.name', 'home_team', 'home']) || '?');
    const eqVisita = f => String(valor(f, ['teams.away.name', 'away_team', 'away']) || '?');
    const estadoDe = f => String(valor(f, ['status', 'status_short', 'state']) || '?');
    const kickoffDe = f => String(valor(f, ['kickoff_utc', 'commence_time', 'start_time', 'date', 'kickoff']) || '?');

    const porLiga = {};
    for (const f of fixtures) {
        const l = ligaDe(f);
        porLiga[l] = (porLiga[l] || 0) + 1;
    }
    console.log(`\nLigas que trae el feed (${Object.keys(porLiga).length} distintas, top 20 por volumen):`);
    for (const [l, n] of Object.entries(porLiga).sort((a, b) => b[1] - a[1]).slice(0, 20)) {
        console.log(`  ${l}: ${n}`);
    }
    const estados = {};
    for (const f of fixtures) estados[estadoDe(f)] = (estados[estadoDe(f)] || 0) + 1;
    console.log(`Estados: ${JSON.stringify(estados)}`);

    // -------- 2) Selección: partidos FUTUROS (scheduled) o en juego, mezcla top + secundarias
    const TOP = /england premier|epl|england.?[cp]hampionship|spain la ?liga|italy serie a\b|germany bundesliga\b|france ligue 1|netherlands eredivisie|portugal primeira|usa mls|argentina liga profesional|brazil serie a\b/i;
    const vivos = fixtures.filter(f => ['scheduled', 'in_play'].includes(estadoDe(f)));
    const ya = new Set();
    const seleccion = [];
    for (const preferTop of [true, false]) {
        for (const f of vivos) {
            if (seleccion.length >= 7) break;
            const l = ligaDe(f);
            const esTop = TOP.test(l);
            if (preferTop !== esTop) continue;
            if (preferTop === false && ya.has(l)) continue;
            if (seleccion.some(s => s.fixture.id === f.id)) continue;
            ya.add(l);
            seleccion.push({ fixture: f, top: esTop });
        }
        if (seleccion.length >= 7) break;
    }
    if (!seleccion.length) {
        console.log('\nNo hay partidos scheduled/in_play en páginas 1-3; usando últimos disponibles.');
        for (const f of fixtures.slice(0, 7)) seleccion.push({ fixture: f, top: TOP.test(ligaDe(f)) });
    }
    console.log('\nMuestra seleccionada (mezcla ligas top / secundarias, partidos futuros o en juego):');
    for (const s of seleccion) {
        const f = s.fixture;
        const goles = f.goals ? ` ${JSON.stringify(f.goals)}` : '';
        console.log(`  [#${f.id}] ${eqLocal(f)} vs ${eqVisita(f)} | ${ligaDe(f)}${s.top ? ' (TOP)' : ''} | estado=${estadoDe(f)} | kickoff=${kickoffDe(f)}${goles}`);
    }

    // -------- 3) Odds por partido (7 requests espaciados)
    const porBookmaker = new Map();   // slug -> { nombre, partidos:Set, mercados:Set, fases:Set }
    const mercadoPorBook = new Map(); // mercado -> Set(slug)
    const registros = [];
    for (let i = 0; i < seleccion.length; i++) {
        if (i > 0) await sleep(SLEEP_ENTRE_ODDS);
        const f = seleccion[i].fixture;
        const r = await api(`/fixtures/${f.id}/odds`, key);
        const etiqueta = `${eqLocal(f)} vs ${eqVisita(f)} (${ligaDe(f)})`;
        console.log(`\n--- ODDS [#${f.id}] ${etiqueta} -> HTTP ${r.status} · ${r.ms} ms${Object.keys(r.hdrs).length ? ' · ' + JSON.stringify(r.hdrs) : ''}`);
        if (!r.ok) { console.log('    sin odds (' + JSON.stringify(r.json)?.slice(0, 200) + ')'); continue; }
        const data = r.json.data || {};
        const bms = Array.isArray(data.bookmakers) ? data.bookmakers : [];
        console.log(`    bookmakers: ${bms.length}`);
        const clavesTop = Object.keys(data).filter(k => k !== 'bookmakers');
        if (clavesTop.length) console.log(`    claves top-level además de bookmakers: ${clavesTop.join(', ')}`);
        for (const bm of bms) {
            const slug = String(bm.slug || bm.name || '?').toLowerCase();
            const nombre = bm.name || bm.slug || '?';
            const mercados = bm.odds && typeof bm.odds === 'object' ? Object.keys(bm.odds) : [];
            if (!porBookmaker.has(slug)) porBookmaker.set(slug, { nombre, partidos: new Set(), mercados: new Set() });
            const reg = porBookmaker.get(slug);
            reg.partidos.add(f.id);
            for (const m of mercados) {
                reg.mercados.add(m);
                if (!mercadoPorBook.has(m)) mercadoPorBook.set(m, new Set());
                mercadoPorBook.get(m).add(slug);
                const fases = Object.keys(bm.odds[m] || {});
                if (fases.length) reg.mercados.add(m + '(' + fases.join('/') + ')');
            }
            console.log(`    · ${slug} (${clasificarBookmaker(slug)}): mercados: ${mercados.join(', ') || '(sin odds)'}`);
        }
        // timestamps de actualización visibles en el payload
        const ts = [];
        buscarTs(data, '', ts);
        if (ts.length) console.log(`    timestamps: ${ts.slice(0, 5).join(' · ')}`);
        registros.push({ etiqueta, id: f.id, data, ms: r.ms });
    }

    // -------- 4) Re-check de cadencia sobre el primer partido con odds
    const primero = registros[0];
    if (primero) {
        await sleep(SLEEP_ENTRE_ODDS);
        const r2 = await api(`/fixtures/${primero.id}/odds`, key);
        console.log(`\n--- CADENCIA: re-fetch de "${primero.etiqueta}" tras >= ${SLEEP_ENTRE_ODDS} ms -> HTTP ${r2.status} · ${r2.ms} ms`);
        if (r2.ok) {
            const a = JSON.stringify(primero.data);
            const b = JSON.stringify(r2.json.data);
            console.log(`    payload idéntico al anterior: ${a === b} (bytes ${a.length} -> ${b.length})`);
            const ts = [];
            buscarTs(r2.json.data || {}, '', ts);
            if (ts.length) console.log(`    timestamps en la 2ª lectura: ${ts.slice(0, 5).join(' · ')}`);
        }
    }

    // -------- 5) Resumen de cobertura
    console.log('\n=== RESUMEN DE COBERTURA (muestra de ' + registros.length + ' partidos) ===');
    console.log('bookmaker | tipo | partidos con odds | mercados que ofrece');
    const orden = [...porBookmaker.entries()].sort((a, b) => b[1].partidos.size - a[1].partidos.size);
    for (const [slug, reg] of orden) {
        console.log(`  ${slug} | ${clasificarBookmaker(slug)} | ${reg.partidos.size}/${registros.length} | ${[...reg.mercados].join(', ')}`);
    }
    console.log('\nMercados con cobertura multi-casa:');
    for (const [m, slugs] of [...mercadoPorBook.entries()].sort((a, b) => b[1].size - a[1].size)) {
        console.log(`  ${m}: ${slugs.size} casas`);
    }
    console.log(`\nRequests totales usados: ${1 + registros.length + (primero ? 1 : 0)} (tope del plan: 10/min)`);
}

main().catch(e => { console.error(e); process.exit(1); });
