'use strict';

/**
 * DETECTOR DE SHOCKS DE NOTICIAS CON MIMO — scripts/detector_shocks_mimo.js
 * =========================================================================
 * Carril aislado (NO toca producción). Busca shocks de información en
 * ligas secundarias donde las noticias NO se pricean en segundos:
 *
 *   1. Toma partidos `scheduled` con kickoff entre +2h y +36h desde /fixtures
 *      de 5DollarFootballAPI, EXCLUYENDO las 5 grandes europeas.
 *   2. Para cada partido (tope 10), descarga titulares de Google News RSS
 *      (when:2d, gratis) de AMBOS equipos.
 *   3. Le pasa a MiMo ÚNICAMENTE titulares/snippets + nombres de equipos y
 *      liga (PROHIBIDO pasar stats de ESPN/FotMob ni cuotas). MiMo no opina
 *      de fútbol ni recomienda ganador: extrae hechos en 4 categorías
 *      cerradas o devuelve {"shock": false, "categoria": "sin_novedad"}.
 *   4. Si shock=true: consulta /fixtures/{id}/odds, guarda 1x2 /
 *      asian_handicap / goal_line del momento y appendea a
 *      datos/shocks_mimo.jsonl para cruzar contra la cuota de cierre
 *      (dataset_tarjetas_corners.jsonl) y medir CLV real.
 *
 * Env: FIVE_DOLLAR_API_KEY, MIMO_API_KEY (o mimo_config.json) · MAX_PARTIDOS (10)
 */

const fs = require('fs');
const path = require('path');

const BASE_5D = 'https://api.5dollarfootballapi.com/v1';
const RAIZ = path.resolve(__dirname, '..');
const SALIDA = path.join(RAIZ, 'datos', 'shocks_mimo.jsonl');
const MAX_PARTIDOS = Math.max(1, Number(process.env.MAX_PARTIDOS) || 10);
const SLEEP_MS = Math.max(500, Number(process.env.SLEEP_MS) || 2000);
const VENTANA_MIN_H = 2;
const VENTANA_MAX_H = 36;
const EXCLUIDAS = /england premier|spain la ?liga|italy serie a\b|germany bundesliga i\b|france ligue 1/i;
// Query dirigida a shocks: términos ES+EN combinados (URL corta) y exclusión de spam SEO de apuestas
const TERMINOS_SHOCK = '(lesión OR baja OR rotación OR suplentes OR descartado OR arquero OR suspendido OR brote OR injured OR "ruled out" OR rotation OR rested OR goalkeeper OR suspended OR illness)';
const EXCLUIR_SEO = '-pronóstico -pronósticos -apuestas -cuotas -"dónde ver" -prediction -odds -"live stream"';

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

function idsConShock(ruta) {
    const set = new Set();
    for (const r of leerJSONL(ruta)) {
        if (r.shock === true && r.fixture_id !== undefined) set.add(String(r.fixture_id));
    }
    return set;
}

function devig_power(odds) {
    if (odds.some(o => !Number.isFinite(o) || o <= 1.01)) return null;
    const s = odds.reduce((a, o) => a + 1 / o, 0);
    if (Math.abs(s - 1) < 1e-12) return odds.map(o => 1 / o);
    let lo = 1e-6, hi = 5.0;
    for (let i = 0; i < 100; i++) {
        const k = (lo + hi) / 2;
        if (odds.reduce((a, o) => a + Math.pow(o, -k), 0) > 1.0) lo = k; else hi = k;
    }
    const k = (lo + hi) / 2;
    return odds.map(o => Math.pow(o, -k));
}

function leerClave(nombre, rutaCfg) {
    const env = String(process.env[nombre] || '').trim();
    if (env) return env;
    try {
        const cfg = JSON.parse(fs.readFileSync(rutaCfg, 'utf8'));
        if (cfg.apiKey) return String(cfg.apiKey).trim();
    } catch (_) {}
    try {
        const m = fs.readFileSync(path.join(RAIZ, '.env'), 'utf8')
            .match(new RegExp(`^\\s*${nombre}\\s*=\\s*([^\\r\\n#]+)`, 'm'));
        if (m) return m[1].trim().replace(/^['"]|['"]$/g, '');
    } catch (_) {}
    return '';
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchJSON(url, headers, timeout = 15000, opts = {}) {
    const t0 = Date.now();
    try {
        const res = await fetch(url, {
            method: opts.method || 'GET',
            headers,
            body: opts.body,
            signal: AbortSignal.timeout(timeout)
        });
        const ms = Date.now() - t0;
        const json = await res.json().catch(() => null);
        return { ok: res.ok, status: res.status, ms, json };
    } catch (e) {
        return { ok: false, status: 0, ms: Date.now() - t0, json: null, error: String(e?.message || e) };
    }
}

async function fetchTexto(url, timeout = 12000) {
    const t0 = Date.now();
    try {
        const res = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (compatible; detector-shocks/1.0)' },
            signal: AbortSignal.timeout(timeout)
        });
        return { ok: res.ok, status: res.status, ms: Date.now() - t0, texto: await res.text() };
    } catch (e) {
        return { ok: false, status: 0, ms: Date.now() - t0, texto: '', error: String(e?.message || e) };
    }
}

// ----------------------------------------------------------------------------
// Google News RSS (gratis, sin auth)
// ----------------------------------------------------------------------------

function parsearRss(xml) {
    const items = [];
    const bloques = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];
    for (const b of bloques) {
        const title = (b.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || '';
        const pub = (b.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '';
        const source = (b.match(/<source[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/source>/) || [])[1] || '';
        const desc = (b.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/) || [])[1] || '';
        items.push({ title: title.trim(), pub: pub.trim(), source: source.trim(), desc: desc.replace(/<[^>]+>/g, '').trim().slice(0, 200) });
    }
    return items;
}

async function titularesEquipo(equipo) {
    const q = encodeURIComponent(`"${equipo}" ${TERMINOS_SHOCK} when:2d ${EXCLUIR_SEO}`);
    const url = `https://news.google.com/rss/search?q=${q}&hl=es&gl=US&ceid=US:es`;
    const r = await fetchTexto(url);
    if (!r.ok) return { items: [], ms: r.ms, error: `HTTP ${r.status}` };
    const hace48h = Date.now() - 48 * 3600 * 1000;
    const items = parsearRss(r.texto)
        .map(it => ({ ...it, ts: Date.parse(it.pub) || 0 }))
        .filter(it => !it.ts || it.ts >= hace48h)
        .slice(0, 8);
    return { items, ms: r.ms };
}

// ----------------------------------------------------------------------------
// MiMo: extracción estricta de hechos (sin opinar de fútbol)
// ----------------------------------------------------------------------------

function construirPrompt(partido, titularesLocal, titularesVisita) {
    const lista = arr => arr.map(t => `- "${t.title}"${t.source ? ` (fuente: ${t.source})` : ''}`).join('\n') || '(sin titulares en las últimas 48h)';
    return `Partido: ${partido.home} vs ${partido.away} (${partido.league}), kickoff ${partido.kickoff_utc}.

[TITULARES RSS - ${partido.home} - últimas 48h]
${lista(titularesLocal)}

[TITULARES RSS - ${partido.away} - últimas 48h]
${lista(titularesVisita)}

Sos un extractor de hechos de noticias. NO sos analista de fútbol: NO predijas
ganador, NO des recomendaciones de apuesta y NO uses conocimiento propio ajeno
a los titulares listados. SOLO clasificás evidencia textual PRESENTE arriba.

Categorías cerradas (elige UNA si shock=true):
- rotacion_masiva: >= 4 titulares distintos reportando rotación/descanso de titulares para este partido.
- baja_critica: titulares sobre lesión/suspensión del arquero titular o del máximo goleador, o brote viral/enfermedad en el plantel.
- contexto_extremo: cancha neutral, partido a puertas cerradas, viaje extenso, paro o huelga que afecte a uno de los equipos.
- basura_de_feed: evidencia de que el partido es Sub-23/reserva/amistoso no oficial u otro contexto que invalide el mercado.

Reglas:
- shock=true SOLO con evidencia textual concreta de los titulares provistos (citá el titular exacto en "titulares").
- Si los titulares son solo previews, resultados de otros partidos o merchandising: {"shock": false, "categoria": "sin_novedad"}.
- NO inventes ni extrapolés más allá del texto citado.

Responde EXCLUSIVAMENTE con JSON válido:
{"shock": true|false, "categoria": "rotacion_masiva"|"baja_critica"|"contexto_extremo"|"basura_de_feed"|"sin_novedad", "titulares": [{"texto": "...", "fuente": "..."}], "resumen": "1-2 frases con los hechos"}`;
}

function extraerJSON(texto) {
    if (!texto) return null;
    const limpio = texto.replace(/```json/gi, '```').replace(/```/g, '');
    const m = limpio.match(/\{[\s\S]*\}/);
    if (!m) return null;
    try { return JSON.parse(m[0]); } catch (_) { return null; }
}

async function pedirMimo(prompt) {
    const t0 = Date.now();
    const body = JSON.stringify({
        model: 'mimo-v2.6-flash',
        messages: [
            { role: 'system', content: 'Sos un extractor de hechos de noticias deportivas. Respondés EXCLUSIVAMENTE JSON válido. Nunca opinás de fútbol ni recomendás ganadores.' },
            { role: 'user', content: prompt }
        ],
        temperature: 0.2,
        max_tokens: 700,
        thinking: { type: 'disabled' }
    });
    const r = await fetchJSON('https://api.xiaomimimo.com/v1/chat/completions', {
        Authorization: `Bearer ${globalThis.__MIMO_KEY}`,
        'Content-Type': 'application/json'
    }, 60000, { method: 'POST', body });
    const ms = Date.now() - t0;
    if (!r.ok || !r.json) return { ok: false, ms, error: `HTTP ${r.status}` };
    const texto = r.json?.choices?.[0]?.message?.content || '';
    return { ok: true, ms, texto, json: extraerJSON(texto) };
}

// ----------------------------------------------------------------------------
// MODO --eval-clv: cruza shocks con cuota de cierre del dataset de cosecha
// ----------------------------------------------------------------------------

function evalClv() {
    const shocks = leerJSONL(SALIDA);
    const dataset = leerJSONL(path.join(RAIZ, 'datos', 'dataset_tarjetas_corners.jsonl'));
    const cierres = new Map(dataset.map(r => [String(r.fixture_id), r]));
    console.log(`=== EVAL-CLV · shocks registrados: ${shocks.length} · partidos con cierre en dataset: ${cierres.size} ===`);

    const filas = [];
    for (const s of shocks) {
        const cierre = cierres.get(String(s.fixture_id));
        if (!cierre) { console.log(`  · #${s.fixture_id} (${s.categoria}) sin cuota de cierre en el dataset aún`); continue; }
        const mom = s.odds_momento?.['1x2'] || null;
        const cierre1x2 = cierre.odds?.['1x2'] || null;
        const faseMom = mom?.closing || mom?.opening || null;
        const faseCierre = cierre1x2?.closing || cierre1x2?.opening || null;
        if (!faseMom || !faseCierre) { console.log(`  · #${s.fixture_id} (${s.categoria}) sin 1x2 comparable (momento o cierre vacío)`); continue; }
        const pMom = devig_power([faseMom.H ?? faseMom.home, faseMom.D ?? faseMom.draw, faseMom.A ?? faseMom.away]);
        const pCie = devig_power([faseCierre.H ?? faseCierre.home, faseCierre.D ?? faseCierre.draw, faseCierre.A ?? faseCierre.away]);
        if (!pMom || !pCie) { console.log(`  · #${s.fixture_id} cuotas inválidas para de-vig`); continue; }
        const cuotasMom = { L: faseMom.H ?? faseMom.home, E: faseMom.D ?? faseMom.draw, V: faseMom.A ?? faseMom.away };
        const clv = {};
        const dpp = {};
        for (const k of ['L', 'E', 'V']) {
            clv[k] = +(pCie[k] * cuotasMom[k] - 1).toFixed(4);
            dpp[k] = +((pCie[k] - pMom[k]) * 100).toFixed(2);
        }
        filas.push({ fixture_id: s.fixture_id, categoria: s.categoria, partido: `${s.home} vs ${s.away}`, pMomento: pMom.map(v => +(v * 100).toFixed(1)), pCierre: pCie.map(v => +(v * 100).toFixed(1)), dpp, clv, detectado: s.detectado_en });
        console.log(`  · #${s.fixture_id} [${s.categoria}] ${s.home} vs ${s.away}`);
        console.log(`      p devig momento L/E/V: ${pMom.map(v => (v * 100).toFixed(1) + '%').join(' / ')} → cierre: ${pCie.map(v => (v * 100).toFixed(1) + '%').join(' / ')}`);
        console.log(`      Δpp (cierre−momento): L${dpp.L >= 0 ? '+' : ''}${dpp.L} E${dpp.E >= 0 ? '+' : ''}${dpp.E} V${dpp.V >= 0 ? '+' : ''}${dpp.V}`);
        console.log(`      CLV (p_cierre × cuota_momento − 1): L${(clv.L * 100).toFixed(1)}% E${(clv.E * 100).toFixed(1)}% V${(clv.V * 100).toFixed(1)}%`);
    }
    if (!filas.length) console.log('\nSin pares shock↔cierre comparables todavía: el cruce se llenará cuando los partidos con shock entren a la cosecha (cuota de cierre).');
    const ruta = path.join(RAIZ, 'scripts', 'eval_shocks_clv_resultado.json');
    fs.writeFileSync(ruta, JSON.stringify({ generado_en: new Date().toISOString(), filas }, null, 1));
    console.log(`Resumen guardado en ${path.basename(ruta)}`);
}

// ----------------------------------------------------------------------------
// MAIN
// ----------------------------------------------------------------------------

async function main() {
    globalThis.__MIMO_KEY = leerClave('MIMO_API_KEY', path.join(RAIZ, 'mimo_config.json'));
    // 5Dollar SOLO desde env/.env (mimo_config.json guarda la clave de MiMo, no la de 5Dollar)
    let key5d = String(process.env.FIVE_DOLLAR_API_KEY || '').trim();
    if (!key5d) {
        try {
            const m = fs.readFileSync(path.join(RAIZ, '.env'), 'utf8')
                .match(/^\s*FIVE_DOLLAR_API_KEY\s*=\s*([^\r\n#]+)/m);
            if (m) key5d = m[1].trim().replace(/^['"]|['"]$/g, '');
        } catch (_) {}
    }
    if (!globalThis.__MIMO_KEY) { console.error('MIMO_API_KEY no encontrada (env ni mimo_config.json).'); process.exit(1); }
    if (!key5d) { console.error('FIVE_DOLLAR_API_KEY no encontrada.'); process.exit(1); }

    const ahora = Date.now();
    if (process.argv.includes('--eval-clv')) { evalClv(); return; }
    console.log(`=== DETECTOR DE SHOCKS · ${new Date().toISOString()} · ventana +${VENTANA_MIN_H}h..+${VENTANA_MAX_H}h · tope ${MAX_PARTIDOS} partidos ===\n`);
    const yaShock = idsConShock(SALIDA);
    if (yaShock.size) console.log(`dedupe: ${yaShock.size} partidos ya marcados con shock (se saltan)`);

    // 1) fixtures (7s entre páginas; reintento único ante 429)
    const fixtures = [];
    for (let page = 1; page <= 6; page++) {
        let r = await fetchJSON(`${BASE_5D}/fixtures?per_page=100&page=${page}`, { Authorization: `Bearer ${key5d}` });
        if (!r.ok && r.status === 429) {
            console.log(`  page=${page}: HTTP 429 (rate limit) — esperando 20s y reintentando...`);
            await sleep(20000);
            r = await fetchJSON(`${BASE_5D}/fixtures?per_page=100&page=${page}`, { Authorization: `Bearer ${key5d}` });
        }
        if (!r.ok || !Array.isArray(r.json?.data)) {
            console.log(`  page=${page}: sin datos (HTTP ${r.status}${r.error ? ` · ${r.error}` : ''})`);
            break;
        }
        fixtures.push(...r.json.data);
        if (!r.json.pagination?.has_more) break;
        await sleep(7000);
    }
    console.log(`fixtures cargados: ${fixtures.length}`);

    // 2) upcoming en ventana, excluyendo las 5 grandes
    const candidatos = fixtures.filter(f => {
        if (f.status !== 'scheduled') return false;
        const ts = Number(f.kickoff_ts) * 1000;
        if (!Number.isFinite(ts) || ts <= 0) return false;
        const horas = (ts - ahora) / 3600000;
        if (horas < VENTANA_MIN_H || horas > VENTANA_MAX_H) return false;
        const liga = String(f?.league?.name || f?.league || '');
        if (EXCLUIDAS.test(liga)) return false;
        return true;
    }).map(f => ({
        id: f.id,
        home: f?.teams?.home?.name || '?',
        away: f?.teams?.away?.name || '?',
        league: f?.league?.name || f?.league || '?',
        kickoff_utc: f.kickoff_utc,
        kickoff_ts: Number(f.kickoff_ts)
    }));
    console.log(`upcoming en ventana (+2h..+36h, excluidas las 5 grandes): ${candidatos.length}`);
    const sinRepetir = candidatos.filter(c => !yaShock.has(String(c.id)));
    if (candidatos.length !== sinRepetir.length) console.log(`saltados por shock ya registrado: ${candidatos.length - sinRepetir.length}`);
    const lote = sinRepetir.slice(0, MAX_PARTIDOS);
    const porLiga = {};
    for (const c of lote) porLiga[c.league] = (porLiga[c.league] || 0) + 1;
    console.log(`muestra a procesar (${lote.length}): ${JSON.stringify(porLiga)}\n`);

    // 3) RSS + MiMo por partido
    let conNoticias = 0;
    let shocks = 0;
    const latencias = [];
    const guardados = [];
    for (const c of lote) {
        const t0 = Date.now();
        const rssL = await titularesEquipo(c.home);
        const rssV = await titularesEquipo(c.away);
        const itemsL = rssL.items, itemsV = rssV.items;
        const hayNoticias = (itemsL.length + itemsV.length) > 0;
        if (hayNoticias) conNoticias++;

        let veredicto = null;
        let msMimo = 0;
        let jsonMimo = null;
        if (hayNoticias) {
            const prompt = construirPrompt(c, itemsL, itemsV);
            const r = await pedirMimo(prompt);
            msMimo = r.ms;
            latencias.push(msMimo);
            jsonMimo = r.json;
            if (!r.ok) veredicto = `HTTP ${r.status} / ${r.error || 'error'}`;
            else if (!r.json) veredicto = 'JSON inválido de MiMo';
            else veredicto = r.json;
        } else {
            veredicto = 'sin titulares RSS';
        }

        const esShock = Boolean(jsonMimo && jsonMimo.shock === true && jsonMimo.categoria && jsonMimo.categoria !== 'sin_novedad');
        let odds = null;
        if (esShock) {
            await sleep(SLEEP_MS);
            const ro = await fetchJSON(`${BASE_5D}/fixtures/${c.id}/odds`, { Authorization: `Bearer ${key5d}` });
            if (ro.ok) {
                const bm = (Array.isArray(ro.json?.data?.bookmakers) ? ro.json.data.bookmakers : [])
                    .find(b => String(b?.slug || '').toLowerCase() === 'bet365') || (ro.json?.data?.bookmakers || [])[0] || null;
                const o = bm?.odds || {};
                odds = {
                    '1x2': o['1x2'] || null,
                    asian_handicap: o.asian_handicap || null,
                    goal_line: o.goal_line || null
                };
            }
            const registro = {
                fixture_id: c.id,
                detectado_en: new Date().toISOString(),
                kickoff_utc: c.kickoff_utc,
                league: c.league,
                home: c.home,
                away: c.away,
                shock: jsonMimo.shock,
                categoria: jsonMimo.categoria,
                titulares: jsonMimo.titulares || [],
                resumen: jsonMimo.resumen || '',
                ms_mimo: msMimo,
                odds_momento: odds
            };
            fs.mkdirSync(path.dirname(SALIDA), { recursive: true });
            fs.appendFileSync(SALIDA, JSON.stringify(registro) + '\n');
            guardados.push(registro);
            shocks++;
        }

        console.log(`· ${c.home} vs ${c.away} (${c.league})`);
        console.log(`   RSS: local=${itemsL.length} visita=${itemsV.length} (${rssL.ms + rssV.ms}ms) · MiMo: ${msMimo}ms`);
        const muestra = [...itemsL.slice(0, 2), ...itemsV.slice(0, 2)]
            .map(t => `"${t.title.slice(0, 85)}"${t.source ? ` [${t.source}]` : ''}`);
        if (muestra.length) console.log(`   titulares limpios: ${muestra.join(' | ')}`);
        if (jsonMimo) {
            const tit = Array.isArray(jsonMimo.titulares) ? jsonMimo.titulares.map(t => `"${String(t.texto || '').slice(0, 90)}"`).join(' | ') : '';
            console.log(`   → shock=${jsonMimo.shock} · categoria=${jsonMimo.categoria}${tit ? ` · titulares: ${tit}` : ''}${odds ? ' · odds guardadas' : ''}`);
        } else if (typeof veredicto === 'string') {
            console.log(`   → ${veredicto}`);
        }
        await sleep(SLEEP_MS);
        void t0;
    }

    // 4) resumen
    console.log('\n=== RESUMEN DETECTOR DE SHOCKS ===');
    console.log(`partidos procesados: ${lote.length} · con noticias frescas RSS: ${conNoticias} (${lote.length ? Math.round(100 * conNoticias / lote.length) : 0}%)`);
    if (latencias.length) {
        const prom = Math.round(latencias.reduce((a, b) => a + b, 0) / latencias.length);
        console.log(`latencia MiMo: media=${prom}ms · min=${Math.min(...latencias)}ms · max=${Math.max(...latencias)}ms (n=${latencias.length})`);
    }
    console.log(`shocks detectados: ${shocks} · registros guardados en ${path.basename(SALIDA)}: ${guardados.length}`);
    for (const g of guardados) {
        console.log(`  · SHOCK [${g.categoria}] ${g.home} vs ${g.away}: ${g.resumen}`);
        for (const t of (g.titulares || []).slice(0, 3)) console.log(`      - "${String(t.texto || '').slice(0, 100)}" (${t.fuente || 's/f'})`);
    }
}

main().catch(e => { console.error(e); process.exit(1); });
