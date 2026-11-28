'use strict';

/**
 * RUNNER PAPER · MOTOR 3 DOMINIO EN VIVO — scripts/correr_motor3_paper.js
 * =======================================================================
 * 100% PAPER (flat 1u por señal). No toca producción ni envía mensajes.
 *
 * Hotfix cuotas reales:
 *   - Cuotas vía derivarCuotasMotor3({bet365, mezclado, golesHome,
 *     golesAway}); bet365 = bloque `live` puro de 5Dollar desde caché
 *     (ya poblado por obtenerResumenEnVivoESPN, sin request extra),
 *     mezclado = `info.cuotas.live` (ESPN/DraftKings) solo como fallback
 *     de dutching 1X2 para D1/X1. Nunca se etiqueta DraftKings como bet365.
 *   - Ventana 45–74 con enVentanaMotor3: filtro grueso con parsearMinuto
 *     sobre el scoreboard antes de llamar a obtenerResumenEnVivoESPN, y
 *     filtro fino con info.minuto antes de evaluar / sleeping. Fuera de
 *     ventana no hay fetch ni sleep(7000).
 *
 * Por corrida:
 *   1. Escanea partidos EN VIVO (ESPN) y construye el estado real por
 *      partido con obtenerResumenEnVivoESPN (stats ESPN + xG FotMob +
 *      contexto 5Dollar + cuotas live ya combinadas).
 *   2. Evalúa las reglas G1/D1/X1 con el módulo puro
 *      scripts/motor3_dominio_vivo.js y persiste señales nuevas en
 *      datos/motor3_dominio_paper.jsonl (antiduplicado fixture_id+regla).
 *   3. Liquida registros PENDIENTES cuyo partido ya finalizó (resultado
 *      desde los fixtures de la corrida o desde dataset_tarjetas_corners).
 *   4. Resumen: escaneados, señales nuevas, liquidadas y yield por regla.
 *
 * Env: FIVE_DOLLAR_API_KEY (o .env) · MAX_ESCANEO (10) · SLEEP_MS (7000)
 */

const fs = require('fs');
const path = require('path');

const MOTOR = require('./motor3_dominio_vivo');

const RAIZ = path.resolve(__dirname, '..');
const JSONL = path.join(RAIZ, 'datos', 'motor3_dominio_paper.jsonl');
const DATASET = path.join(RAIZ, 'datos', 'dataset_tarjetas_corners.jsonl');
const MAX_ESCANEO = Math.max(1, Number(process.env.MAX_ESCANEO) || 10);
const SLEEP_MS = Math.max(500, Number(process.env.SLEEP_MS) || 7000);

function obtenerApiKey() {
    const env = String(process.env.FIVE_DOLLAR_API_KEY || '').trim();
    if (env) return env;
    try {
        const m = fs.readFileSync(path.join(RAIZ, '.env'), 'utf8')
            .match(/^\s*FIVE_DOLLAR_API_KEY\s*=\s*([^\r\n#]+)/m);
        if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
    } catch (_) {}
    return '';
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function leerJSONL(ruta) {
    const out = [];
    try {
        for (const l of fs.readFileSync(ruta, 'utf8').split('\n')) {
            if (!l.trim()) continue;
            try { out.push(JSON.parse(l)); } catch (_) {}
        }
    } catch (_) {}
    return out;
}

async function fetchJSON(url, timeout = 15000) {
    const key = obtenerApiKey();
    try {
        const res = await fetch(url, {
            headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(timeout)
        });
        const json = await res.json().catch(() => null);
        return { ok: res.ok && json?.success === 1, status: res.status, json };
    } catch (e) {
        return { ok: false, status: 0, json: null, error: String(e?.message || e) };
    }
}

/** Construye el estadoPartido para el motor desde el resumen ESPN real. */
function construirEstado(f, info) {
    const cv = info.contextoVivo || {};
    // "Presión activa últimos 10 min" = misma regla que usa el bot para
    // anunciarla: >= 3 eventos recientes y share >= 0.28 de un lado.
    const shareL = Number(cv.sharePresionRec10L ?? 0.5);
    const hayPresion = Number(cv.eventosRec10Total ?? 0) >= 3 && Math.abs(shareL - 0.5) >= 0.22;
    return {
        fixture_id: String(info.partidoId || f.id),
        liga: info.ligaNombre || f?.league?.name || '',
        home: info.local?.nombre || f?.teams?.home?.name || '',
        away: info.visitante?.nombre || f?.teams?.away?.name || '',
        minuto: Number(info.minuto) || 0,
        goles_home: info.local?.goles ?? 0,
        goles_away: info.visitante?.goles ?? 0,
        xg_home: Number(info.statsL?.expectedGoals) >= 0 ? Number(info.statsL.expectedGoals) : null,
        xg_away: Number(info.statsV?.expectedGoals) >= 0 ? Number(info.statsV.expectedGoals) : null,
        tiros_area_home: info.statsL?.shotsInsideBox ?? cv.tirosAreaL ?? null,
        tiros_area_away: info.statsV?.shotsInsideBox ?? cv.tirosAreaV ?? null,
        ocasiones_claras_home: Number(cv.ocasionClaraL ?? 0),
        ocasiones_claras_away: Number(cv.ocasionClaraV ?? 0),
        rojas_home: Number(info.statsL?.redCards ?? 0),
        rojas_away: Number(info.statsV?.redCards ?? 0),
        presion_home: hayPresion && shareL > 0.5,
        presion_away: hayPresion && shareL < 0.5
    };
}

/**
 * Bloque `live` puro de 5Dollar desde CACHE (sin request de red).
 * obtenerResumenEnVivoESPN ya pobló cacheOdds/cacheLista vía
 * obtenerCuotasMatch (fixtures + odds); esta llamada solo lee ese
 * caché con soloCache:true. Devuelve c5.live o null si no hay caché.
 * derivarCuotasMotor3 valida con esBet365() que el proveedor sea bet365;
 * si trae otro libro, no se etiqueta como bet365 (G1/AH0 quedan null y
 * D1/X1 usan dutching sobre el mezclado).
 */
async function obtenerBet365CacheSoloCache(nombreLocal, nombreVisita) {
    try {
        const FIVE_DOLLAR = require('../ia/vivo/five_dollar_cliente');
        const c5 = await FIVE_DOLLAR.obtenerCuotasMatch(nombreLocal, nombreVisita, {
            esEnVivo: true,
            soloCache: true
        });
        return c5?.live || null;
    } catch (_) {
        return null;
    }
}

/** Cuotas vía derivarCuotasMotor3: bet365 puro (caché) + mezclado ESPN. */
async function construirCuotas(estado, info) {
    const mezclado = info?.cuotas?.live || null;
    const bet365 = await obtenerBet365CacheSoloCache(estado.home, estado.away);
    return MOTOR.derivarCuotasMotor3({
        bet365,
        mezclado,
        golesHome: estado.goles_home,
        golesAway: estado.goles_away
    });
}

function main() {
    const ahora = new Date().toISOString();
    const registros = leerJSONL(JSONL);
    const porClave = new Set(registros.map(r => MOTOR.claveSenal(r.fixture_id, r.regla)));
    console.log(`[motor3 ${ahora}] dataset: ${registros.length} señales (${porClave.size} claves)`);

    // 1) partidos en vivo (ESPN)
    const VIVO = require('../ia/vivo_global');
    return VIVO.obtenerPartidosGlobal({ soloEnVivo: true }).then(async (vivos) => {
        console.log(`partidos en vivo: ${vivos.length}`);
        const ESPN = require('../ia/vivo/espn_cliente');
        const lote = vivos.slice(0, MAX_ESCANEO);
        let senalesNuevas = 0;

        for (const f of lote) {
            try {
                // Filtro grueso ANTES de gastar requests: minuto del scoreboard.
                // Fuera de ventana 45–74: sin fetch, sin sleep (continue salta sleep).
                const minutoLista = Number(VIVO.parsearMinuto(f.estado)?.minuto ?? 0) || 0;
                if (!MOTOR.enVentanaMotor3(minutoLista)) {
                    console.log(`· ${f?.local?.nombre || '?'} (${minutoLista}') fuera de ventana 45–74, sin fetch/sleep`);
                    continue;
                }
                const info = await ESPN.obtenerResumenEnVivoESPN(f.id || f.partidoId);
                if (!info || info.esFinal || !info.esEnVivo) continue;

                const estado = construirEstado(f, info);
                // Filtro fino ANTES de evaluar/sleep: el resumen puede dar otro minuto.
                if (!MOTOR.enVentanaMotor3(estado.minuto)) {
                    console.log(`· ${estado.home} (${estado.minuto}') fuera de ventana 45–74 tras resumen, sin evaluar/sleep`);
                    continue;
                }
                const cuotas = await construirCuotas(estado, info);
                const r = MOTOR.evaluarDominioVivo(estado, cuotas);
                if (!r.disparo) {
                    console.log(`· ${estado.home} ${estado.goles_home}-${estado.goles_away} ${estado.away} (${estado.minuto}') → sin señal (${r.motivo})`);
                    continue;
                }
                const clave = MOTOR.claveSenal(estado.fixture_id, r.regla);
                if (porClave.has(clave)) {
                    console.log(`· ${clave} ya registrada (antiduplicado)`);
                    continue;
                }
                const registro = {
                    timestamp: new Date().toISOString(),
                    fixture_id: estado.fixture_id,
                    liga: estado.liga,
                    equipos: `${estado.home} vs ${estado.away}`,
                    minuto: estado.minuto,
                    marcador_disparo: { home: estado.goles_home, away: estado.goles_away },
                    regla: r.regla,
                    mercado: r.mercado,
                    seleccion: r.seleccion,
                    linea: r.linea ?? null,
                    linea_abs: (r.linea_abs !== undefined ? r.linea_abs : null),
                    cuota: r.cuota,
                    fuente_cuota: r.fuente_cuota ?? null,
                    libro: r.libro ?? null,
                    snapshot: {
                        xg_home: estado.xg_home, xg_away: estado.xg_away,
                        tiros_area_home: estado.tiros_area_home, tiros_area_away: estado.tiros_area_away,
                        ocasiones_claras_home: estado.ocasiones_claras_home ?? estado.ocasiones_claras_home,
                        ocasiones_claras_away: estado.ocasiones_claras_away ?? estado.ocasiones_claras_away,
                        rojas_home: estado.rojas_home, rojas_away: estado.rojas_away,
                        presion_home: estado.presion_home, presion_away: estado.presion_away
                    },
                    estado: 'PENDIENTE'
                };
                fs.mkdirSync(path.dirname(JSONL), { recursive: true });
                fs.appendFileSync(JSONL, JSON.stringify(registro) + '\n');
                porClave.add(clave);
                registros.push(registro);
                senalesNuevas++;
                console.log(`  ✅ SEÑAL [${r.regla}] ${r.seleccion} @${r.cuota} — ${registro.equipos} (${estado.minuto}')`);
            } catch (e) {
                console.log(`· error evaluando ${f?.id || '?'}: ${e.message}`);
            }
            await sleep(SLEEP_MS);
        }

        // 2) liquidación de PENDIENTES con partido finalizado
        const finales = new Map();
        for (const f of vivos) {
            if (f.esFinal || f.estado === 'Final') {
                finales.set(String(f.id || f.partidoId), { home: f?.local?.goles ?? 0, away: f?.visitante?.goles ?? 0 });
            }
        }
        for (const f of leerJSONL(DATASET)) {
            if (!f.goals) continue;
            if (!finales.has(String(f.fixture_id))) {
                finales.set(String(f.fixture_id), { home: f.goals.home ?? 0, away: f.goals.away ?? 0 });
            }
        }

        let liquidadas = 0;
        const out = [];
        for (const r of registros) {
            if (r.estado !== 'PENDIENTE') { out.push(r); continue; }
            const marcadorFinal = finales.get(String(r.fixture_id));
            if (!marcadorFinal) { out.push(r); continue; }
            const liq = MOTOR.liquidarSenalMotor3(r, marcadorFinal);
            out.push({ ...r, resultado_final: marcadorFinal, estado: liq.resultado, profit_u: liq.profit_u, detalle: liq.detalle, liquidada_en: new Date().toISOString() });
            liquidadas++;
            console.log(`  🔔 liquidada [${r.regla}] ${r.equipos}: ${liq.resultado} (${liq.profit_u}u)`);
        }
        out.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
        fs.mkdirSync(path.dirname(JSONL), { recursive: true });
        fs.writeFileSync(JSONL, out.map(r => JSON.stringify(r)).join('\n') + (out.length ? '\n' : ''));

        // 3) resumen
        console.log('\n=== RESUMEN MOTOR 3 (paper) ===');
        console.log(`escaneados: ${lote.length} · señales nuevas: ${senalesNuevas} · liquidadas: ${liquidadas}`);
        const porRegla = {};
        for (const r of out) {
            if (r.estado === 'PENDIENTE') continue;
            const k = r.regla || '?';
            porRegla[k] = porRegla[k] || { n: 0, profit: 0 };
            porRegla[k].n++;
            porRegla[k].profit += Number(r.profit_u) || 0;
        }
        for (const [k, v] of Object.entries(porRegla)) {
            console.log(`  ${k}: ${v.n} liquidadas · profit acumulado ${v.profit >= 0 ? '+' : ''}${v.profit.toFixed(2)}u · yield ${(100 * v.profit / v.n).toFixed(1)}%`);
        }
        if (!Object.keys(porRegla).length) console.log('  (sin liquidaciones aún)');
    }).catch(e => { console.error('[motor3] error:', e); process.exit(1); });
}

main();
