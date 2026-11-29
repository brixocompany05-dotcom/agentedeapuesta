#!/usr/bin/env node
'use strict';

require('./env').loadEnv();

/**
 * probe_m3.js — F0: verifica si 5Dollar publica mercados reales de
 * team totals o next goal con cuota Bet365 para partidos live.
 *
 * No escribe en producción. Solo:
 *   - lee la API key existente de 5Dollar (env/.env, sin imprimirla),
 *   - consulta fixtures live y el JSON crudo de /odds de hasta 3 partidos,
 *   - inspecciona rutas/claves y deja un JSON en data/.
 *
 * Uso:
 *   node research/live_analyst/probe_m3.js
 *   node research/live_analyst/probe_m3.js --max 2
 */

const fs = require('fs');
const path = require('path');
const FIVE = require('../../ia/vivo/five_dollar_cliente');

const BASE_URL = 'https://api.5dollarfootballapi.com/v1';
const DATA_DIR = path.join(__dirname, 'data');
const OUT_PATH = path.join(DATA_DIR, 'probe_m3_result.json');
const MIN_GAP_MS = 1200;

let lastCall = 0;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function truncate(value, max = 220) {
    const s = typeof value === 'string' ? value : JSON.stringify(value);
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

async function fetchJson(endpoint) {
    const key = FIVE.obtenerFiveDollarApiKey();
    if (!key) throw new Error('FIVE_DOLLAR_API_KEY no configurada');
    const wait = MIN_GAP_MS - (Date.now() - lastCall);
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    let res;
    for (let attempt = 1; attempt <= 3; attempt++) {
        res = await fetch(`${BASE_URL}${endpoint}`, {
            headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(10000)
        });
        if (res.status !== 429) break;
        const retryAfter = Number(res.headers.get('retry-after')) || (attempt * 5);
        console.log(`  [429] esperando ${retryAfter}s antes de reintentar...`);
        await sleep(retryAfter * 1000);
    }
    if (!res || !res.ok) {
        throw new Error(`5Dollar HTTP ${res ? res.status : 'sin respuesta'} en ${endpoint}`);
    }
    const json = await res.json();
    if (json?.success !== 1) throw new Error(`5Dollar success!=1 en ${endpoint}`);
    return json;
}

function walk(value, prefix, out, depth = 0) {
    if (depth > 6 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
        value.slice(0, 8).forEach((v, i) => walk(v, `${prefix}[${i}]`, out, depth + 1));
        return;
    }
    if (typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value)) {
        const p = prefix ? `${prefix}.${k}` : k;
        out.push({ path: p, key: k, value: v });
        walk(v, p, out, depth + 1);
    }
}

function isM3Key(key) {
    const k = String(key).toLowerCase();
    if (k === 'teams' || k === 'team') return false;
    return /(team[_-]?total|team[_-]?goal|team[_-]?over|team[_-]?line|next[_-]?goal)/.test(k);
}

function main() {
    const argv = process.argv.slice(2);
    const maxArg = argv.indexOf('--max');
    const max = maxArg >= 0 ? Math.max(1, Math.min(5, Number(argv[maxArg + 1]) || 2)) : 2;

    return (async () => {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        console.log('Probe M3 — 5Dollar / fixtures live / odds crudo');
        console.log(`Máximo de partidos a inspeccionar: ${max}\n`);

        const fixtures = [];
        for (let page = 1; page <= 3; page++) {
            const fixturesJson = await fetchJson(`/fixtures?per_page=100&page=${page}`);
            const batch = Array.isArray(fixturesJson.data) ? fixturesJson.data : [];
            fixtures.push(...batch);
            if (!fixturesJson.pagination?.has_more) break;
        }
        const statusCounts = fixtures.reduce((acc, f) => {
            const s = String(f.status || '(sin status)').toLowerCase();
            acc[s] = (acc[s] || 0) + 1;
            return acc;
        }, {});
        const liveStatuses = new Set(['in_play', 'inplay', 'live', '1h', '2h', 'halftime', 'ht']);
        const live = fixtures.filter(f => liveStatuses.has(String(f.status || '').toLowerCase()));
        console.log(`Fixtures recibidos: ${fixtures.length}; status: ${JSON.stringify(statusCounts)}`);
        console.log(`Fixtures live detectados: ${live.length}`);

        // Si no hay live, inspeccionar un partido terminado como fallback estructural.
        // El resultado se marca como "inconclusive" para M3 live.
        const finishedStatuses = new Set(['finished', 'ft', 'full_time', 'full-time', 'ended', 'after_extra_time', 'after_penalties']);
        const finished = fixtures.filter(f => finishedStatuses.has(String(f.status || '').toLowerCase()));
        const sampleKind = live.length ? 'live' : (finished.length ? 'finished_fallback' : 'none');
        const goalTotal = (f) => Number(f?.goals?.home || 0) + Number(f?.goals?.away || 0);
        const minuteOf = (f) => Number(f?.time?.minute ?? f?.time?.elapsed ?? f?.minute ?? 0);
        const liveOrdered = live.slice().sort((a, b) => {
            const aM2 = goalTotal(a) === 0 && minuteOf(a) >= 15 && minuteOf(a) <= 40 ? 0 : 1;
            const bM2 = goalTotal(b) === 0 && minuteOf(b) >= 15 && minuteOf(b) <= 40 ? 0 : 1;
            return aM2 - bM2;
        });
        const candidates = live.length ? liveOrdered.slice(0, max) : finished.slice(0, Math.min(max, 1));
        if (!live.length && finished.length) {
            console.log('ADVERTENCIA: no hay fixtures live; se inspecciona 1 terminado solo para ver la estructura del JSON.');
        }
        if (live.length) {
            const f0 = live[0];
            console.log(`Ejemplo fixture keys: ${Object.keys(f0).join(', ')}`);
            console.log(`Ejemplo fixture: ${truncate(f0, 700)}`);
        }

        const checked = [];
        for (const fixture of candidates) {
            const id = String(fixture.id);
            const home = fixture?.teams?.home?.name || '?';
            const away = fixture?.teams?.away?.name || '?';
            console.log(`\n- ${id} ${home} vs ${away} (${fixture.status})`);
            try {
                const oddsJson = await fetchJson(`/fixtures/${id}/odds`);
                const data = oddsJson.data;
                const nodes = [];
                walk(data, '', nodes);
                const m3Paths = nodes.filter(n =>
                    isM3Key(n.key) ||
                    (typeof n.value === 'string' && isM3Key(n.value))
                );
                const bet365Mentions = nodes.filter(n => {
                    const v = typeof n.value === 'string' ? n.value.toLowerCase() : '';
                    return v.includes('bet365');
                });
                const bms = Array.isArray(data?.bookmakers) ? data.bookmakers : [];
                const b365 = bms.find(b => String(b?.slug || b?.name || '').toLowerCase().includes('bet365'));
                const marketNodes = [];
                if (b365) {
                    walk(b365, 'bookmakers[bet365]', marketNodes);
                }
                const marketNames = marketNodes
                    .filter(n => ['name', 'market', 'label', 'slug'].includes(String(n.key).toLowerCase()))
                    .map(n => `${n.path}=${truncate(n.value, 100)}`)
                    .slice(0, 40);
                const o = b365?.odds || {};
                const marketSnapshot = {
                    score: { home: fixture?.goals?.home ?? null, away: fixture?.goals?.away ?? null },
                    minute: minuteOf(fixture),
                    goal_line_inplay: o?.goal_line?.inplay || null,
                    goal_line_half_inplay: o?.goal_line_half?.inplay || null,
                    goal_line_fixed_lines: Array.isArray(o?.goal_line_fixed)
                        ? o.goal_line_fixed.map(x => x?.line).filter(v => Number.isFinite(Number(v)))
                        : [],
                    btts_inplay: o?.btts?.inplay || null,
                };
                const topKeys = data && typeof data === 'object' && !Array.isArray(data)
                    ? Object.keys(data).slice(0, 30)
                    : [];
                console.log(`  odds.data keys: ${topKeys.join(', ') || '(no objeto)'}`);
                console.log(`  rutas M3 encontradas: ${m3Paths.length}`);
                for (const p of m3Paths.slice(0, 12)) {
                    console.log(`    ${p.path} = ${truncate(p.value)}`);
                }
                console.log(`  menciones Bet365: ${bet365Mentions.length}`);
                for (const p of bet365Mentions.slice(0, 5)) {
                    console.log(`    ${p.path} = ${truncate(p.value)}`);
                }
                if (b365) {
                    console.log(`  Bet365 keys: ${Object.keys(b365).join(', ')}`);
                    console.log(`  Bet365 odds keys: ${Object.keys(b365.odds || {}).join(', ') || '(sin odds)'}`);
                    console.log(`  Bet365 odds sample: ${truncate(b365.odds, 1800)}`);
                    console.log(`  Bet365 markets/nombres: ${marketNames.slice(0, 12).join(' | ') || '(sin nombres)'}`);
                    console.log(`  Mercado M1/M2: ${JSON.stringify(marketSnapshot)}`);
                }
                checked.push({
                    fixture_id: id,
                    match: `${home} vs ${away}`,
                    status: fixture.status,
                    score: marketSnapshot.score,
                    minute: marketSnapshot.minute,
                    top_level_keys: topKeys,
                    bet365_keys: b365 ? Object.keys(b365) : [],
                    bet365_market_names: marketNames,
                    market_snapshot: marketSnapshot,
                    m3_paths: m3Paths.slice(0, 30).map(p => ({ path: p.path, value: truncate(p.value) })),
                    bet365_mentions: bet365Mentions.slice(0, 10).map(p => ({ path: p.path, value: truncate(p.value) }))
                });
            } catch (e) {
                console.log(`  ERROR: ${e.message}`);
                checked.push({
                    fixture_id: id,
                    match: `${home} vs ${away}`,
                    status: fixture.status,
                    error: e.message
                });
            }
        }

        const withM3 = checked.filter(c => Array.isArray(c.m3_paths) && c.m3_paths.length > 0);
        const withBet365 = checked.filter(c => Array.isArray(c.bet365_mentions) && c.bet365_mentions.length > 0);
        const structurallyFound = withM3.length > 0 && withBet365.length > 0;
        const supported = sampleKind === 'live' && structurallyFound;
        const reason = sampleKind === 'none'
            ? 'No se recibieron fixtures live ni terminados; probe sin muestra. M3 no se puede validar.'
            : sampleKind === 'finished_fallback'
                ? (structurallyFound
                    ? 'Se encontró la estructura en un partido terminado, pero no en un partido live; NO es concluyente para M3 live.'
                    : 'No se encontró la estructura de team totals/next goal ni Bet365 en el partido terminado de fallback; M3 no disponible.')
                : (supported
                    ? 'Se encontraron claves de team totals/next goal y menciones de Bet365 en un partido live; validar parser/línea exacta antes de habilitar M3.'
                    : 'No se encontraron simultáneamente claves de team totals/next goal y Bet365 en partidos live; M3 no disponible.');

        const result = {
            generated_at: new Date().toISOString(),
            source: '5DollarFootballAPI /fixtures/{id}/odds (raw)',
            sample_kind: sampleKind,
            live_fixtures_seen: live.length,
            status_counts: statusCounts,
            structurally_found: structurallyFound,
            checked,
            m3_supported: supported,
            m3_conclusive: sampleKind === 'live',
            reason,
            mvp_fallback: supported ? null : 'MVP F0/F1 sale con M1 + M2; M3 queda solo en model_predictions (sin alertas).'
        };

        fs.writeFileSync(OUT_PATH, JSON.stringify(result, null, 2), 'utf8');
        console.log(`\nResultado: ${supported ? 'M3 POSIBLE (requiere parser/validación)' : 'M3 NO DISPONIBLE'}`);
        console.log(`Guardado: ${OUT_PATH}`);
        if (!supported) console.log(result.mvp_fallback);
        return 0;
    })().catch(err => {
        console.error(`Probe M3 falló: ${err.message}`);
        return 1;
    });
}

if (require.main === module) main().then(code => process.exit(code));

module.exports = { main };
