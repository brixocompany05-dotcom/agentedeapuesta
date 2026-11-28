'use strict';

/**
 * COSECHADOR FORWARD DE TARJETAS Y CÓRNERS — scripts/cosechar_tarjetas_corners.js
 * ================================================================================
 * Dataset forward para el modelo de Tarjetas/Córners (Binomial Negativa + LightGBM).
 * Corre 2x/día vía GitHub Actions (o local). NO toca producción: solo lectura de la
 * API y append a un JSONL propio.
 *
 * Flujo:
 *   1. Lee `datos/dataset_tarjetas_corners.jsonl` (si existe) y deduplica por fixture_id.
 *   2. Recorre `/fixtures?per_page=100&page=N` mientras has_more (tope 6 páginas).
 *   3. Filtra `status=finished` no vistos; tope por corrida (MAX_ODDS_POR_CORRIDA).
 *   4. Por cada partido nuevo: `/fixtures/{id}/odds` con espaciado ~6.5s (10 req/min).
 *   5. Append de 1 línea JSONL por partido: resultados (goles/córners/tarjetas Y/R)
 *      + odds opening/closing de card_line, card_asian, corner_line, corner_asian,
 *      1x2, goal_line y asian_handicap.
 *
 * Env: FIVE_DOLLAR_API_KEY (o .env) · MAX_ODDS_POR_CORRIDA (default 120 ≈ 13 min a 6.5s/req) · SLEEP_MS (default 6500)
 */

const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://api.5dollarfootballapi.com/v1';
const RAIZ = path.resolve(__dirname, '..');
const DATASET = process.env.DATASET_PATH || path.join(RAIZ, 'datos', 'dataset_tarjetas_corners.jsonl');
const MAX_PAGINAS = 6;
const MAX_ODDS_POR_CORRIDA = Math.max(1, Number(process.env.MAX_ODDS_POR_CORRIDA) || 120);
const SLEEP_MS = Math.max(1000, Number(process.env.SLEEP_MS) || 6500);

function obtenerApiKey() {
    const env = String(process.env.FIVE_DOLLAR_API_KEY || '').trim();
    if (env) return env;
    try {
        const raw = fs.readFileSync(path.join(RAIZ, '.env'), 'utf8');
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
            signal: AbortSignal.timeout(15000)
        });
    } catch (e) {
        return { status: 0, ms: Date.now() - t0, json: null, ok: false, error: String(e?.message || e) };
    }
    const ms = Date.now() - t0;
    let json = null;
    try { json = await res.json(); } catch (_) {}
    return { status: res.status, ms, json, ok: res.ok && json?.success === 1 };
}

/** Fases opening/closing crudas de un mercado (se descarta inplay para mantener el dataset liviano). */
function fasesOCP(v) {
    if (!v || typeof v !== 'object') return null;
    const limpiar = (b) => {
        if (!b || typeof b !== 'object') return null;
        const out = {};
        let hay = false;
        for (const [k, val] of Object.entries(b)) {
            if (val === null || val === undefined || val === '') continue;
            const n = Number(val);
            out[k] = Number.isFinite(n) ? +n.toFixed(3) : val;
            hay = true;
        }
        return hay ? out : null;
    };
    const opening = limpiar(v.opening);
    const closing = limpiar(v.closing);
    return (opening || closing) ? { opening, closing } : null;
}

function construirRegistro(f, oddsRaw) {
    const bm = (Array.isArray(oddsRaw?.bookmakers) ? oddsRaw.bookmakers : [])
        .find(b => String(b?.slug || '').toLowerCase() === 'bet365')
        || (Array.isArray(oddsRaw?.bookmakers) ? oddsRaw.bookmakers : [])[0] || null;
    const o = bm?.odds || {};
    return {
        fixture_id: f.id,
        cosechado_el: new Date().toISOString(),
        kickoff_utc: f.kickoff_utc || null,
        league: f?.league?.name || f?.league || null,
        home: f?.teams?.home?.name || null,
        away: f?.teams?.away?.name || null,
        goals: f.goals || null,
        corners: f.corners || null,
        cards: f.cards || null,
        odds: {
            card_line: fasesOCP(o.card_line),
            card_asian: fasesOCP(o.card_asian),
            corner_line: fasesOCP(o.corner_line),
            corner_asian: fasesOCP(o.corner_asian),
            '1x2': fasesOCP(o['1x2']),
            goal_line: fasesOCP(o.goal_line),
            asian_handicap: fasesOCP(o.asian_handicap)
        }
    };
}

function pct(n, d) { return d ? `${(100 * n / d).toFixed(1)}%` : 'n/d'; }

async function main() {
    const key = obtenerApiKey();
    if (!key) { console.error('FIVE_DOLLAR_API_KEY no encontrada (env ni .env).'); process.exit(1); }

    fs.mkdirSync(path.dirname(DATASET), { recursive: true });

    // 1) dedupe contra el JSONL persistente
    const vistos = new Set();
    if (fs.existsSync(DATASET)) {
        for (const linea of fs.readFileSync(DATASET, 'utf8').split('\n')) {
            if (!linea.trim()) continue;
            try { vistos.add(String(JSON.parse(linea).fixture_id)); } catch (_) {}
        }
    }
    console.log(`[cosecha ${new Date().toISOString()}] dataset: ${vistos.size} partidos ya guardados (${path.basename(DATASET)})`);

    // 2) recorrer fixtures mientras has_more
    const fixtures = [];
    for (let page = 1; page <= MAX_PAGINAS; page++) {
        const r = await api(`/fixtures?per_page=100&page=${page}`, key);
        if (!r.ok || !Array.isArray(r.json?.data)) break;
        fixtures.push(...r.json.data);
        if (!r.json.pagination?.has_more) break;
        await sleep(SLEEP_MS);
    }
    const finalizados = fixtures.filter(f => f.status === 'finished');
    const nuevos = finalizados.filter(f => !vistos.has(String(f.id)));
    console.log(`fixtures: ${fixtures.length} · finalizados: ${finalizados.length} · nuevos por procesar: ${nuevos.length}`);

    // 3) odds por partido nuevo (tope por corrida para no exceder timeouts)
    const lote = nuevos.slice(0, MAX_ODDS_POR_CORRIDA);
    if (nuevos.length > lote.length) {
        console.log(`tope por corrida: ${MAX_ODDS_POR_CORRIDA} · quedan ${nuevos.length - lote.length} para la próxima corrida`);
    }

    let guardados = 0;
    let conCardLine = 0, conCornerLine = 0, conCardAsian = 0, conCornerAsian = 0, con1x2 = 0;
    let fallos = 0;
    for (const f of lote) {
        await sleep(SLEEP_MS);
        const r = await api(`/fixtures/${f.id}/odds`, key);
        if (!r.ok) {
            fallos++;
            console.log(`  · #${f.id} HTTP ${r.status} sin odds (${r.error || 'api'}) — se omite esta corrida`);
            continue;
        }
        const reg = construirRegistro(f, r.json.data);
        fs.appendFileSync(DATASET, JSON.stringify(reg) + '\n');
        vistos.add(String(f.id));
        guardados++;
        if (reg.odds.card_line) conCardLine++;
        if (reg.odds.card_asian) conCardAsian++;
        if (reg.odds.corner_line) conCornerLine++;
        if (reg.odds.corner_asian) conCornerAsian++;
        if (reg.odds['1x2']) con1x2++;
        console.log(`  · #${f.id} ${reg.home} vs ${reg.away} (${reg.league}) · corners=${reg.corners?.home ?? '?'}-${reg.corners?.away ?? '?'} · cards=${reg.cards?.home?.yellow ?? '?'}/Y · card_line=${reg.odds.card_line ? 'sí' : 'no'} · corner_line=${reg.odds.corner_line ? 'sí' : 'no'}`);
    }

    // 4) resumen
    console.log('\n=== RESUMEN DE COSECHA ===');
    console.log(`Nuevos guardados: ${guardados}/${nuevos.length} (fallos API: ${fallos}) · dataset total ahora: ${vistos.size}`);
    console.log(`Cobertura de odds en lo cosechado hoy: card_line ${pct(conCardLine, guardados)} · corner_line ${pct(conCornerLine, guardados)} · card_asian ${pct(conCardAsian, guardados)} · corner_asian ${pct(conCornerAsian, guardados)} · 1x2 ${pct(con1x2, guardados)}`);
    if (!guardados && !fallos) console.log('Sin partidos nuevos: todo ya estaba en el dataset.');
}

main().catch(e => { console.error(e); process.exit(1); });
