'use strict';

/**
 * SNAPSHOT DE ASIMETRÍA DE ESTADO EN VIVO · CÓRNERS
 * =================================================
 * scripts/snapshot_inplay_corners.js
 * Captura el ESTADO EN VIVO (marcador + córners + tarjetas al minuto exacto)
 * junto con el precio IN-PLAY de corner_line/corner_asian, en dos ventanas
 * exactas donde el estado suele desincronizarse del precio:
 *   · HT : minuto 42-50 (o descanso)
 *   · 2T : minuto 55-72
 * Deduplica por (fixture_id, ventana) contra datos/snapshots_inplay_corners.jsonl.
 * Al final (o con --settle) liquida los snapshots cuyo partido ya finalizó,
 * escribiendo datos/snapshots_inplay_settled.jsonl con final_corners/final_goals
 * para medir ROI real contra corner_line.inplay.
 *
 * Respeta 10 req/min (6.5s entre requests, tope 30 odds por corrida).
 * SIN workflow de CI todavía: primero corrida real manual.
 *
 * Env: FIVE_DOLLAR_API_KEY (o .env) · SLEEP_MS (6500) · MAX_ODDS (30)
 */

const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://api.5dollarfootballapi.com/v1';
const RAIZ = path.resolve(__dirname, '..');
const SNAPSHOTS = path.join(RAIZ, 'datos', 'snapshots_inplay_corners.jsonl');
const SETTLED = path.join(RAIZ, 'datos', 'snapshots_inplay_settled.jsonl');
const DATASET = path.join(RAIZ, 'datos', 'dataset_tarjetas_corners.jsonl');
const MAX_PAGINAS = 6;
const MAX_ODDS = Math.max(1, Number(process.env.MAX_ODDS) || 30);
const SLEEP_MS = Math.max(1000, Number(process.env.SLEEP_MS) || 6500);
const SOLO_SETTLE = process.argv.includes('--settle');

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
        return { status: 0, json: null, ok: false, error: String(e?.message || e) };
    }
    let json = null;
    try { json = await res.json(); } catch (_) {}
    return { status: res.status, json, ok: res.ok && json?.success === 1 };
}

function leerJSONL(ruta) {
    const out = [];
    if (!fs.existsSync(ruta)) return out;
    for (const linea of fs.readFileSync(ruta, 'utf8').split('\n')) {
        if (!linea.trim()) continue;
        try { out.push(JSON.parse(linea)); } catch (_) {}
    }
    return out;
}

/** Minuto del partido: 1) número en status_reason/status_code; 2) halftime explícito; 3) estimación temporal. */
function minutoDe(f, ahora) {
    const sr = String(f.status_reason || '').trim();
    const sc = String(f.status_code || '').trim();
    if (/half|descanso|entremedio|ht\b/i.test(sr)) return { minuto: 45, fuente: 'status_reason:halftime', ht: true };
    const mSr = sr.match(/(\d{1,3})/);
    if (mSr) {
        const m = Number(mSr[1]);
        if (m >= 1 && m <= 130) return { minuto: m, fuente: 'status_reason', ht: false };
    }
    if (/half|ht\b/i.test(sc)) return { minuto: 45, fuente: 'status_code:halftime', ht: true };
    const mSc = sc.match(/^(\d{1,3})$/); // 5Dollar trae el minuto real en status_code
    if (mSc) {
        const m = Number(mSc[1]);
        if (m >= 1 && m <= 130) return { minuto: m, fuente: 'status_code', ht: false };
    }
    const ts = Number(f.kickoff_ts);
    if (Number.isFinite(ts) && ts > 0) {
        const base = ts > 1e12 ? ts : ts * 1000;
        const elapsed = (ahora - base) / 60000;
        let minuto;
        if (elapsed <= 47) minuto = elapsed;
        else if (elapsed <= 62) minuto = 46; // franja de descanso aproximada
        else minuto = Math.max(1, elapsed - 17); // 2T: descuenta ~17 min de descanso+adicional 1T
        return { minuto, fuente: 'estimado_desde_kickoff', ht: false };
    }
    return { minuto: null, fuente: 'desconocido', ht: false };
}

function ventanaDe(minutoInfo) {
    if (minutoInfo.ht) return 'HT';
    const m = minutoInfo.minuto;
    if (m === null) return null;
    if (m >= 42 && m <= 50) return 'HT';
    if (m >= 55 && m <= 72) return '2T';
    return null;
}

function limpiarFase(v) {
    if (!v || typeof v !== 'object') return null;
    const out = {};
    let hay = false;
    for (const [k, val] of Object.entries(v)) {
        if (val === null || val === undefined || val === '') continue;
        const n = Number(val);
        out[k] = Number.isFinite(n) ? +n.toFixed(3) : val;
        hay = true;
    }
    return hay ? out : null;
}

function construirRegistro(f, oddsRaw, minutoInfo, ventana) {
    const bm = (Array.isArray(oddsRaw?.bookmakers) ? oddsRaw.bookmakers : [])
        .find(b => String(b?.slug || '').toLowerCase() === 'bet365')
        || (Array.isArray(oddsRaw?.bookmakers) ? oddsRaw.bookmakers : [])[0] || null;
    const o = bm?.odds || {};
    return {
        fixture_id: f.id,
        ventana,
        minute: Math.round(minutoInfo.minuto * 10) / 10,
        minute_source: minutoInfo.fuente,
        league: f?.league?.name || f?.league || null,
        home: f?.teams?.home?.name || null,
        away: f?.teams?.away?.name || null,
        captured_at: new Date().toISOString(),
        goals_now: f.goals || null,
        corners_now: f.corners || null,
        cards_now: f.cards || null,
        prematch_opening: {
            '1x2': limpiarFase(o['1x2']?.opening),
            asian_handicap: limpiarFase(o.asian_handicap?.opening),
            goal_line: limpiarFase(o.goal_line?.opening),
            corner_line: limpiarFase(o.corner_line?.opening)
        },
        inplay: {
            corner_line: limpiarFase(o.corner_line?.inplay),
            corner_asian: limpiarFase(o.corner_asian?.inplay)
        }
    };
}

function resultadoDe(f) {
    if (!f || f.status !== 'finished') return null;
    return {
        final_goals: { home: f?.goals?.home ?? null, away: f?.goals?.away ?? null },
        final_corners: { home: f?.corners?.home ?? null, away: f?.corners?.away ?? null },
        final_cards: f.cards || null
    };
}

/** Línea .25/.75 → [[mitad_inferior, 0.5], [mitad_superior, 0.5]]; entera/.5 → [[línea, 1.0]]. */
function partesDeLinea(linea) {
    const f = Math.round((Math.abs(linea) % 0.5) * 100) / 100;
    if (Math.abs(f - 0.25) < 1e-6) {
        const b = Math.floor(linea * 2) / 2;
        return [[b, 0.5], [b + 0.5, 0.5]];
    }
    return [[linea, 1.0]];
}

/**
 * Liquidación de un lado (over|under) para cualquier línea (.5, entera, cuarto).
 * Entera con empate exacto → push (retorno 0.0). Cuarto → media ganada/perdida.
 * Devuelve { retorno (unidades por 1 apostado), resultado, win_frac, push_frac }.
 */
function liquidarLado(total, linea, precio, lado) {
    let ret = 0.0, win = 0.0, push = 0.0, lose = 0.0;
    for (const [h, w] of partesDeLinea(linea)) {
        const adj = lado === 'over' ? (total - h) : (h - total);
        if (adj > 1e-9) { ret += w * (precio - 1); win += w; }
        else if (adj < -1e-9) { ret += w * (-1); lose += w; }
        else { push += w; }
    }
    ret = Math.round(ret * 10000) / 10000;
    let resultado;
    if (win >= 1) resultado = 'ganada';
    else if (win > 0) resultado = ret > 1e-9 ? 'media_ganada' : (ret < -1e-9 ? 'media_perdida' : 'nula');
    else if (push >= 1) resultado = 'nula';
    else if (push > 0) resultado = 'media_perdida';
    else resultado = 'perdida';
    return { retorno: ret, resultado, win_frac: win, push_frac: push };
}

/** Liquida snapshots contra resultados disponibles; append a SETTLED (dedupe por fixture_id+ventana). */
function liquidar(snapshots, resultadosPorId) {
    const yaSettled = new Set(leerJSONL(SETTLED).map(s => `${s.fixture_id}_${s.ventana}`));
    let liquidados = 0;
    for (const s of snapshots) {
        const clave = `${s.fixture_id}_${s.ventana}`;
        if (yaSettled.has(clave)) continue;
        const res = resultadosPorId.get(String(s.fixture_id));
        if (!res) continue;
        const cl = s.inplay?.corner_line || null;
        const totalFinal = (res.final_corners.home ?? 0) + (res.final_corners.away ?? 0);
        const linea = cl?.line ?? null;
        const settlement = (linea !== null && (cl.over ?? null) !== null && (cl.under ?? null) !== null)
            ? {
                line: linea, over_price: cl.over, under_price: cl.under, total_final: totalFinal,
                over: liquidarLado(totalFinal, linea, cl.over, 'over'),
                under: liquidarLado(totalFinal, linea, cl.under, 'under')
            }
            : null;
        const registro = {
            ...s,
            settled_at: new Date().toISOString(),
            final_corners: res.final_corners,
            final_goals: res.final_goals,
            final_cards: res.final_cards,
            corner_line_inplay: cl,
            corner_total_final: totalFinal,
            corner_settlement: settlement
        };
        fs.appendFileSync(SETTLED, JSON.stringify(registro) + '\n');
        yaSettled.add(clave);
        liquidados++;
    }
    return liquidados;
}

async function main() {
    const key = obtenerApiKey();
    if (!key) { console.error('FIVE_DOLLAR_API_KEY no encontrada.'); process.exit(1); }
    fs.mkdirSync(path.dirname(SNAPSHOTS), { recursive: true });

    const ahora = Date.now();
    const snapshotsPrevios = leerJSONL(SNAPSHOTS);
    const vistos = new Set(snapshotsPrevios.map(s => `${s.fixture_id}_${s.ventana}`));
    console.log(`[snapshot ${new Date().toISOString()}] snapshots previos: ${snapshotsPrevios.length} (ventanas únicas: ${vistos.size})`);

    // 1) fixtures del día (también sirven de fuente de resultados para liquidar)
    const fixtures = [];
    for (let page = 1; page <= MAX_PAGINAS; page++) {
        const r = await api(`/fixtures?per_page=100&page=${page}`, key);
        if (!r.ok || !Array.isArray(r.json?.data)) break;
        fixtures.push(...r.json.data);
        if (!r.json.pagination?.has_more) break;
        await sleep(SLEEP_MS);
    }
    console.log(`fixtures cargados: ${fixtures.length}`);

    const resultadosPorId = new Map();
    for (const f of fixtures) {
        const res = resultadoDe(f);
        if (res) resultadosPorId.set(String(f.id), res);
    }
    // reforzar con el dataset de cosecha (partidos de días previos)
    for (const f of leerJSONL(DATASET)) {
        if (!resultadosPorId.has(String(f.fixture_id)) && f.corners && f.goals) {
            resultadosPorId.set(String(f.fixture_id), {
                final_goals: { home: f.goals.home ?? null, away: f.goals.away ?? null },
                final_corners: { home: f.corners.home ?? null, away: f.corners.away ?? null },
                final_cards: f.cards || null
            });
        }
    }
    console.log(`resultados disponibles para liquidar: ${resultadosPorId.size}`);

    let nuevosGuardados = 0;
    let conCornerInplay = 0;
    const ejemplos = [];

    if (!SOLO_SETTLE) {
        // 2) in-play en ventana
        const enJuego = fixtures.filter(f => f.status === 'in_play');
        const razones = {};
        for (const f of enJuego) {
            const sr = `${f.status_reason ?? ''}|${f.status_code ?? ''}`;
            razones[sr] = (razones[sr] || 0) + 1;
        }
        console.log(`in_play: ${enJuego.length} · status_reason|code observados: ${JSON.stringify(razones)}`);

        const enVentana = [];
        for (const f of enJuego) {
            const mi = minutoDe(f, ahora);
            const v = ventanaDe(mi);
            if (!v) continue;
            const clave = `${f.id}_${v}`;
            if (vistos.has(clave)) continue;
            enVentana.push({ f, mi, v, clave });
        }
        const porVentana = {};
        for (const s of enVentana) porVentana[s.v] = (porVentana[s.v] || 0) + 1;
        console.log(`en ventana (nuevos): ${enVentana.length} · por ventana: ${JSON.stringify(porVentana)} · fuentes de minuto: ${JSON.stringify(enVentana.reduce((a, s) => (a[s.mi.fuente] = (a[s.mi.fuente] || 0) + 1, a), {}))}`);

        const lote = enVentana.slice(0, MAX_ODDS);
        if (enVentana.length > lote.length) console.log(`tope por corrida: ${MAX_ODDS} · ${enVentana.length - lote.length} quedan para la próxima`);

        for (const s of lote) {
            await sleep(SLEEP_MS);
            const r = await api(`/fixtures/${s.f.id}/odds`, key);
            if (!r.ok) { console.log(`  · #${s.f.id} HTTP ${r.status} sin odds`); continue; }
            const reg = construirRegistro(s.f, r.json.data, s.mi, s.v);
            fs.appendFileSync(SNAPSHOTS, JSON.stringify(reg) + '\n');
            vistos.add(s.clave);
            nuevosGuardados++;
            if (reg.inplay.corner_line) conCornerInplay++;
            if (ejemplos.length < 2) ejemplos.push(reg);
            console.log(`  · [#${s.f.id} ${s.v} ${reg.minute}'${reg.minute_source === 'estimado_desde_kickoff' ? '~' : ''}] ${reg.home} ${reg.goals_now?.home ?? '?'}-${reg.goals_now?.away ?? '?'} ${reg.away} · corners ${reg.corners_now?.home ?? '?'}/${reg.corners_now?.away ?? '?'} · corner_line.inplay=${reg.inplay.corner_line ? JSON.stringify(reg.inplay.corner_line) : 'vacío'}`);
        }
    }

    // 3) liquidación automática
    const liquidados = liquidar(snapshotsPrevios, resultadosPorId);

    console.log('\n=== RESUMEN SNAPSHOT IN-PLAY ===');
    console.log(`nuevos snapshots: ${nuevosGuardados} · con corner_line.inplay poblado: ${nuevosGuardados ? pctStr(conCornerInplay, nuevosGuardados) : 'n/d'} · snapshots totales: ${snapshotsPrevios.length + nuevosGuardados}`);
    console.log(`liquidados ahora: ${liquidados} (dataset hermano: ${path.basename(SETTLED)})`);
    if (ejemplos.length) {
        console.log('\n--- EJEMPLOS REALES CAPTURADOS ---');
        for (const e of ejemplos) console.log(JSON.stringify(e, null, 1));
    }
}

function pctStr(a, b) { return `${(100 * a / b).toFixed(1)}% (${a}/${b})`; }

if (require.main === module) {
    main().catch(e => { console.error(e); process.exit(1); });
}

module.exports = { partesDeLinea, liquidarLado };
