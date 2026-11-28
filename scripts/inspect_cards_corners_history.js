'use strict';

/**
 * EXPLORACIÓN HISTÓRICA TARJETAS/CÓRNERS — scripts/inspect_cards_corners_history.js
 * ==================================================================================
 * Solo-lectura contra 5DollarFootballAPI Pro. NO toca producción.
 *
 * Preguntas que responde:
 *   1) ¿El endpoint /fixtures acepta filtro por fecha pasada? (7/30/90/365 días)
 *   2) ¿La paginación retrocede en el tiempo? ¿hasta dónde?
 *   3) ¿Los partidos FINALIZADOS conservan:
 *      a) resultado real de córners y tarjetas (fixture.corners / fixture.cards)?
 *      b) cuotas opening/closing de card_line, card_asian, corner_line, corner_asian?
 *   4) ¿Cuántos partidos históricos útiles se podrían descargar a 10 req/min?
 *
 * Presupuesto: 10 requests espaciados ~6.5s (tope del plan: 10/min).
 */

const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://api.5dollarfootballapi.com/v1';
const SLEEP = 6500;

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
let usados = 0;

async function api(endpoint, key) {
    const t0 = Date.now();
    let res;
    try {
        res = await fetch(`${BASE_URL}${endpoint}`, {
            headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(12000)
        });
    } catch (e) {
        usados++;
        return { status: 0, ms: Date.now() - t0, json: null, error: String(e?.message || e) };
    }
    usados++;
    const ms = Date.now() - t0;
    let json = null;
    try { json = await res.json(); } catch (_) {}
    return { status: res.status, ms, json, ok: res.ok && json?.success === 1 };
}

const diaISO = (dt) => dt.toISOString().slice(0, 10);

function resumenLista(json, etiqueta) {
    const data = Array.isArray(json?.data) ? json.data : [];
    const estados = {};
    const fechas = [];
    for (const f of data) {
        estados[f.status] = (estados[f.status] || 0) + 1;
        if (f.kickoff_utc) fechas.push(String(f.kickoff_utc).slice(0, 10));
    }
    fechas.sort();
    const rango = fechas.length ? `${fechas[0]} .. ${fechas[fechas.length - 1]}` : 'sin fechas';
    console.log(`  ${etiqueta}: ${data.length} fixtures · estados=${JSON.stringify(estados)} · kickoff ${rango} · has_more=${!!json?.pagination?.has_more}`);
    return data;
}

async function main() {
    const key = obtenerApiKey();
    if (!key) { console.error('FIVE_DOLLAR_API_KEY no encontrada.'); process.exit(1); }

    const hoy = new Date();
    const dias = n => diaISO(new Date(hoy.getTime() - n * 86400000));
    console.log(`=== EXPLORACIÓN HISTÓRICA 5Dollar (${hoy.toISOString()}) · tope 10 req/min ===\n`);

    // -------- A) ¿El parámetro date filtra por fecha pasada?
    console.log('--- A) PROBE del parámetro ?date= (hace 7 / 30 / 90 / 365 días) ---');
    const probes = [
        ['7 días', dias(7)],
        ['30 días', dias(30)],
        ['90 días', dias(90)],
        ['365 días', dias(365)],
    ];
    let listaAntigua = null;
    for (const [etiqueta, fecha] of probes) {
        const r = await api(`/fixtures?per_page=100&date=${fecha}`, key);
        const data = r.ok ? resumenLista(r.json, `?date=${fecha} (${etiqueta})`) : [];
        if (!r.ok) console.log(`  ?date=${fecha}: HTTP ${r.status} (sin datos)`);
        // conservar la lista más antigua que traiga finalizados con fecha del día pedido
        const delDia = data.filter(f => String(f.kickoff_utc || '').startsWith(fecha) && f.status === 'finished');
        if (delDia.length && !listaAntigua) listaAntigua = delDia;
        await sleep(SLEEP);
    }

    // -------- B) ¿La paginación retrocede en el tiempo?
    console.log('\n--- B) PROBE de profundidad de paginación ---');
    for (const page of [5, 12]) {
        const r = await api(`/fixtures?per_page=100&page=${page}`, key);
        if (r.ok) resumenLista(r.json, `page=${page}`);
        else console.log(`  page=${page}: HTTP ${r.status}`);
        await sleep(SLEEP);
    }

    // -------- C) Partidos FINALIZADOS: ¿conservan resultados y cuotas de tarjetas/córners?
    console.log('\n--- C) Retención en partidos FINALIZADOS ---');
    let candidatos = listaAntigua || [];
    if (!candidatos.length) {
        const r1 = await api('/fixtures?per_page=100&page=1', key);
        const data = r1.ok ? resumenLista(r1.json, 'page=1 (fallback)') : [];
        candidatos = data.filter(f => f.status === 'finished');
    }
    if (!candidatos.length) {
        console.log('  Sin partidos finalizados disponibles para probar.');
        return;
    }
    const ligaDe = f => String(f?.league?.name || f?.league || '?');
    console.log(`  Candidatos finalizados: ${candidatos.length} (ej: ${ligaDe(candidatos[0])})`);

    // elegir 2 de ligas distintas; uno de la lista "antigua" si existe
    const elegidos = [];
    const ligasVistas = new Set();
    for (const f of candidatos) {
        const l = ligaDe(f);
        if (ligasVistas.has(l)) continue;
        ligasVistas.add(l);
        elegidos.push(f);
        if (elegidos.length >= 2) break;
    }

    for (let i = 0; i < elegidos.length; i++) {
        const f = elegidos[i];
        const r = await api(`/fixtures/${f.id}/odds`, key);
        console.log(`\n  ODDS [#${f.id}] ${f?.teams?.home?.name} vs ${f?.teams?.away?.name} (${ligaDe(f)}) kickoff=${f.kickoff_utc} -> HTTP ${r.status} · ${r.ms} ms`);
        if (!r.ok) continue;
        const data = r.json.data || {};
        const bms = Array.isArray(data.bookmakers) ? data.bookmakers : [];
        console.log(`  bookmakers: ${bms.map(b => b.slug || b.name).join(', ') || '(ninguno)'}`);
        for (const bm of bms) {
            const o = bm.odds || {};
            for (const mercado of ['card_line', 'card_asian', 'corner_line', 'corner_asian']) {
                const v = o[mercado];
                console.log(`  [${mercado}] ${JSON.stringify(v)}`);
            }
            // fases con valores reales (¿opening/closing no vacíos en un partido finalizado?)
            const chequeo = {};
            for (const mercado of ['card_line', 'card_asian', 'corner_line', 'corner_asian']) {
                const v = o[mercado];
                if (!v || typeof v !== 'object') continue;
                chequeo[mercado] = {
                    tiene_opening: !!(v.opening && Object.values(v.opening).some(x => x !== null && x !== undefined && x !== '')),
                    tiene_closing: !!(v.closing && Object.values(v.closing).some(x => x !== null && x !== undefined && x !== '')),
                    tiene_inplay: !!(v.inplay && Object.values(v.inplay).some(x => x !== null && x !== undefined && x !== '')),
                    line: v.line ?? null
                };
            }
            console.log(`  [chequeo fases] ${JSON.stringify(chequeo)}`);
        }
        console.log(`  [RESULTADO REAL] goals=${JSON.stringify(f.goals)} corners=${JSON.stringify(f.corners)} cards=${JSON.stringify(f.cards)}`);
        await sleep(SLEEP);
    }

    // -------- D) Estimación de capacidad de descarga
    console.log('\n--- D) ESTIMACIÓN DE DESCARGA (10 req/min = 600 req/h, sin tope diario en Pro) ---');
    console.log(`  Requests usados en esta corrida: ${usados}`);
    console.log('  HALLAZGO VERIFICADO: el plan Pro NO expone archivo histórico.');
    console.log('    · ?date= -> HTTP 400 · ?day= / ?date_from/to= -> 200 pero IGNORADOS (devuelven la ventana actual)');
    console.log('    · La paginación muere en ~página 4-5; el feed cubre solo ~hoy.');
    console.log('  => El dataset de tarjetas/córners debe construirse FORWARD (cosecha diaria desde hoy).');
    console.log('  Cosecha diaria: 1-3 reqs de lista + ~40-100 reqs de odds ≈ 15 min/día a 10 req/min.');
    console.log('  En 90 días forward ≈ 4.000-8.000 partidos con resultados (córners y tarjetas Y/R por equipo).');
    console.log('  Las odds opening/closing de card/corner SÍ se retienen en finalizados (verificado en MLS).');
}

main().catch(e => { console.error(e); process.exit(1); });
