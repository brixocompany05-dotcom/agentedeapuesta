/**
 * AUTO-ALIMENTACIÓN REAL
 * ======================
 * Diferencia con la versión anterior: un resultado real YA NO solo incrementa
 * un contador. Ahora:
 *   1) se guarda el par (predicción, resultado real) en `predicciones_ia`;
 *   2) se RE-ESTIMA el modelo Dixon-Coles de esa liga con esos resultados
 *      reales y se escriben factor_local / promedio_goles / rho en la BD
 *      (antes eran SIEMPRE los defaults 1.15 / 2.45);
 *   3) se actualizan los ratings online por SGD con el marcador real;
 *   4) se descubren lecciones por contraste estadístico sobre subgrupos,
 *      con tamaño mínimo de muestra y efecto medido (nada precargado);
 *   5) se registra un evento auditable.
 *
 * `modelo_avanzado.js` lee estos parámetros -> el resultado cambia λ -> el
 * conocimiento se auto-alimenta de verdad.
 */

const fs = require('fs');
const U = require('./util');
const { RUTAS } = require('./config');
const PARAM = require('./parametros');
const DC = require('./fit_dixon_coles');

let BD = null, RE = null, MEM = null, FB = null;
function bd() { if (!BD) BD = require('../base_datos_quant').obtenerDB(); return BD; }
function ratings() { if (!RE) RE = require('../ratings_engine'); return RE; }
function memoria() { if (!MEM) MEM = require('../memoria_aprendizaje'); return MEM; }
function fbSync() { if (!FB) { try { FB = require('./firebase_sync'); } catch (e) {} } return FB; }

/** Div de football-data.co.uk <-> id de liga ESPN. */
const MAPA = {
    'eng.1': 'E0', 'esp.1': 'SP1', 'ita.1': 'I1', 'ger.1': 'D1', 'fra.1': 'F1',
    'mex.1': 'MEX', 'bra.1': 'BRA', 'arg.1': 'ARG', 'usa.1': 'USA',
    'ned.1': 'N1', 'por.1': 'P1', 'eng.2': 'E1', 'bel.1': 'B1', 'tur.1': 'T1', 'sco.1': 'SC0'
};
const INVERSO = Object.fromEntries(Object.entries(MAPA).map(([a, b]) => [b, a]));
const divDe = ligaId => MAPA[ligaId] || ligaId;
const ligaDe = div => INVERSO[div] || div;

function asegurarTablas() {
    const db = bd();
    db.exec(`
        CREATE TABLE IF NOT EXISTS predicciones_ia (
            id TEXT PRIMARY KEY,
            partido_id TEXT, liga TEXT, div TEXT, fecha TEXT,
            local TEXT, visitante TEXT,
            prob_local REAL, prob_empate REAL, prob_visita REAL,
            prob_dc_local REAL, prob_dc_empate REAL, prob_dc_visita REAL,
            prob_ml_local REAL, prob_ml_empate REAL, prob_ml_visita REAL,
            prob_q_local REAL, prob_q_empate REAL, prob_q_visita REAL,
            joint6_json TEXT, cuotas_json TEXT,
            mercado TEXT, cuota REAL, aprobado INTEGER, motivo TEXT,
            prediccion_vetada INTEGER DEFAULT 0,
            marcador_final TEXT, y_real INTEGER, acierto INTEGER, log_loss REAL,
            minuto INTEGER, metadata_json TEXT,
            fecha_analisis TEXT, fecha_resultado TEXT
        );
        CREATE TABLE IF NOT EXISTS eventos_aprendizaje (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fecha TEXT, tipo TEXT, liga TEXT, payload TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_pred_liga ON predicciones_ia(liga, fecha);
        CREATE INDEX IF NOT EXISTS idx_pred_real ON predicciones_ia(y_real);
    `);
    // Columnas nuevas en calibracion_algoritmo (SQLite no tiene ADD COLUMN IF NOT EXISTS)
    const cols = db.prepare(`PRAGMA table_info(calibracion_algoritmo)`).all().map(c => c.name);
    if (!cols.includes('rho')) db.exec(`ALTER TABLE calibracion_algoritmo ADD COLUMN rho REAL DEFAULT 0`);
    if (!cols.includes('ultima_reestimacion')) db.exec(`ALTER TABLE calibracion_algoritmo ADD COLUMN ultima_reestimacion TEXT`);
    if (!cols.includes('log_loss_medio')) db.exec(`ALTER TABLE calibracion_algoritmo ADD COLUMN log_loss_medio REAL`);

    // Columnas para el A/B acumulativo de la capa cuántica EN VIVO (no validada).
    const cp = db.prepare(`PRAGMA table_info(predicciones_ia)`).all().map(c => c.name);
    if (!cp.includes('log_loss_vivo')) db.exec(`ALTER TABLE predicciones_ia ADD COLUMN log_loss_vivo REAL`);
    if (!cp.includes('acierto_vivo')) db.exec(`ALTER TABLE predicciones_ia ADD COLUMN acierto_vivo INTEGER`);
    if (!cp.includes('precio_cambio')) db.exec(`ALTER TABLE predicciones_ia ADD COLUMN precio_cambio INTEGER DEFAULT 0`);
    if (!cp.includes('precios_reales')) db.exec(`ALTER TABLE predicciones_ia ADD COLUMN precios_reales INTEGER DEFAULT 0`);
    if (!cp.includes('prediccion_vetada')) db.exec(`ALTER TABLE predicciones_ia ADD COLUMN prediccion_vetada INTEGER DEFAULT 0`);
}

/**
 * Siembra `ratings.json` con los parámetros ESTIMADOS por MLE (no con ceros).
 * Así `ratings_engine.tieneRatingsSuficientes()` se cumple desde el día 1 y
 * la rama de ratings online de modelo_avanzado.js deja de estar muerta.
 */
function bootstrapRatings() {
    // Se siembra con parámetros ESTIMADOS aunque el gate haya rechazado la
    // recomendación: la estimación es real, la autorización es otra cosa.
    const a = PARAM.leerEntrenado();
    if (!a.ligas || !Object.keys(a.ligas).length) return { sembrado: false, motivo: 'No hay parámetros entrenados' };
    try {
        const FS = require('./feature_store');
        const crudos = FS.cargarPartidosCrudos();
        const conteo = {};
        for (const r of crudos) {
            const k = `${r.liga}|${r.local}`, k2 = `${r.liga}|${r.visita}`;
            conteo[k] = (conteo[k] || 0) + 1;
            conteo[k2] = (conteo[k2] || 0) + 1;
        }
        const estado = { version: '3.0.0-bootstrap-MLE', generadoEn: new Date().toISOString(), ligas: {} };
        for (const [div, L] of Object.entries(a.ligas)) {
            const equipos = {};
            for (const nombre of Object.keys(L.att || {})) {
                const n = Math.max(5, conteo[`${div}|${nombre}`] || 5);
                equipos[nombre] = { att: L.att[nombre], def: L.def[nombre] || 0, n };
            }
            // También la clave ESPN para que funcione con ligaId del feed en vivo
            estado.ligas[div] = { mu: L.mu, home: L.home, equipos };
            estado.ligas[ligaDe(div)] = { mu: L.mu, home: L.home, equipos };
        }
        fs.writeFileSync(RUTAS.ratings, JSON.stringify(estado, null, 2), 'utf8');
        return { sembrado: true, ligas: Object.keys(estado.ligas).length, equipos: Object.values(a.ligas).reduce((s, L) => s + Object.keys(L.att || {}).length, 0) };
    } catch (e) { return { sembrado: false, motivo: e.message }; }
}

/**
 * Devuelve la PRIMERA jugada oficial (aprobado = 1 y mercado no nulo) registrada
 * para un partido, garantizando la regla inmutable: 1 partido = 1 sola jugada oficial.
 */
function obtenerJugadaOficialPartido(partidoId, dbOverride = null) {
    if (!partidoId) return null;
    try {
        const db = dbOverride || bd();
        if (!dbOverride) asegurarTablas();
        return db.prepare(`
            SELECT id, partido_id, liga, local, visitante, mercado, cuota, aprobado, motivo, minuto, metadata_json, fecha_analisis
            FROM predicciones_ia
            WHERE partido_id = ? AND aprobado = 1 AND mercado IS NOT NULL AND mercado <> ''
            ORDER BY COALESCE(fecha_analisis, fecha) ASC, COALESCE(minuto, 0) ASC
            LIMIT 1
        `).get(String(partidoId)) || null;
    } catch (e) {
        return null;
    }
}

/**
 * Marca en `metadata_json` que la jugada oficial existente de un partido fue
 * mostrada al usuario (en /radar, /ticket o consulta directa), sin modificar
 * el mercado, minuto ni cuota originales (regla inmutable).
 */
function marcarJugadaMostradaAlUsuario(partidoId, origenUsuario = 'RADAR', dbOverride = null) {
    if (!partidoId) return false;
    try {
        const db = dbOverride || bd();
        const oficial = obtenerJugadaOficialPartido(partidoId, db);
        if (!oficial) return false;
        let meta = {};
        try { meta = JSON.parse(oficial.metadata_json || '{}') || {}; } catch (e) { meta = {}; }
        if (meta.mostradoAlUsuario === true && meta.origenUsuario) return true;
        meta.mostradoAlUsuario = true;
        meta.origenUsuario = meta.origenUsuario || origenUsuario;
        meta.mostradoAlUsuarioEn = meta.mostradoAlUsuarioEn || new Date().toISOString();
        db.prepare(`UPDATE predicciones_ia SET metadata_json = ? WHERE id = ?`)
            .run(JSON.stringify(meta), oficial.id);
        if (!dbOverride) fbSync()?.syncPrediccionPorId(oficial.id, db);
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * Devuelve el Set de `partido_id` que ya tuvieron un pronóstico oficial
 * entregado al usuario (en /radar, chat o /ticket) recientemente, para que
 * `/radar` los omita en las siguientes tandas y busque partidos nuevos.
 */
function obtenerPartidosMostradosAlUsuario(dbOverride = null, horas = 36) {
    const out = new Set();
    try {
        const db = dbOverride || bd();
        if (!dbOverride) asegurarTablas();
        const corteIso = new Date(Date.now() - Math.max(1, Number(horas) || 36) * 3600 * 1000).toISOString();
        const rows = db.prepare(`
            SELECT DISTINCT partido_id
            FROM predicciones_ia
            WHERE aprobado = 1
              AND partido_id IS NOT NULL
              AND metadata_json LIKE '%"mostradoAlUsuario":true%'
              AND COALESCE(fecha_analisis, fecha) >= ?
        `).all(corteIso);
        for (const r of rows) {
            if (r?.partido_id) out.add(String(r.partido_id));
        }
    } catch (e) {}
    return out;
}

/**
 * Parsea un JSON de cuotas guardado en SQLite.
 * Devuelve SIEMPRE un objeto plano: `"null"`, `"[]"` o JSON corrupto se
 * normalizan a `{}` para que nadie haga `a[k]` sobre null y reviente.
 */
function parsearCuotasJson(raw) {
    try {
        const obj = JSON.parse(raw);
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch (_) {
        return {};
    }
}

/** Guarda la predicción ANTES de conocer el resultado (combustible del aprendizaje). */
function guardarPrediccion(reg, dbOverride = null) {
    if (!dbOverride) asegurarTablas();
    const db = dbOverride || bd();
    const pidStr = String(reg.partidoId || '');

    // Regla estricta: si este partido ya tiene una jugada oficial (aprobado=1),
    // jamás se registra ni se sobrescribe con una segunda apuesta distinta.
    if (reg.aprobado && reg.mercado && pidStr) {
        const oficialExistente = obtenerJugadaOficialPartido(pidStr, db);
        if (oficialExistente) {
            if (reg.metadata?.mostradoAlUsuario) {
                marcarJugadaMostradaAlUsuario(pidStr, reg.metadata.origen || 'USUARIO', db);
            }
            return oficialExistente.id;
        }
    }

    // La clave incluye el MINUTO: queremos MUCHOS snapshots por partido
    // (minuto 20, 45, 70...) para poder entrenar un modelo EN VIVO con el
    // marcador final como etiqueta. Un solo registro por partido no sirve.
    const min = (reg.minuto === undefined || reg.minuto === null || reg.minuto === '')
        ? 'pre' : String(reg.minuto).replace(/[^\w]/g, '').slice(0, 8);
    const id = `PRED_${reg.partidoId || Date.now()}_${min}`;
    const p = reg.p || [1 / 3, 1 / 3, 1 / 3];
    const pdc = reg.pDC || p, pml = reg.pML || p, pq = reg.pQ || p;
    db.prepare(`
        INSERT INTO predicciones_ia (
            id, partido_id, liga, div, fecha, local, visitante,
            prob_local, prob_empate, prob_visita,
            prob_dc_local, prob_dc_empate, prob_dc_visita,
            prob_ml_local, prob_ml_empate, prob_ml_visita,
            prob_q_local, prob_q_empate, prob_q_visita,
            joint6_json, cuotas_json, mercado, cuota, aprobado, motivo,
            prediccion_vetada, minuto, metadata_json, fecha_analisis
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
            prob_local=excluded.prob_local, prob_empate=excluded.prob_empate,
            prob_visita=excluded.prob_visita,
            prob_dc_local=excluded.prob_dc_local, prob_dc_empate=excluded.prob_dc_empate,
            prob_dc_visita=excluded.prob_dc_visita,
            prob_ml_local=excluded.prob_ml_local, prob_ml_empate=excluded.prob_ml_empate,
            prob_ml_visita=excluded.prob_ml_visita,
            prob_q_local=excluded.prob_q_local, prob_q_empate=excluded.prob_q_empate,
            prob_q_visita=excluded.prob_q_visita,
            joint6_json=excluded.joint6_json, cuotas_json=excluded.cuotas_json,
            mercado=excluded.mercado, cuota=excluded.cuota,
            aprobado=excluded.aprobado, motivo=excluded.motivo,
            prediccion_vetada=excluded.prediccion_vetada,
            minuto=excluded.minuto, metadata_json=excluded.metadata_json,
            fecha_analisis=excluded.fecha_analisis
    `).run(
        id, String(reg.partidoId || ''), String(reg.ligaId || ''), divDe(reg.ligaId),
        new Date().toISOString().slice(0, 10), reg.local || '', reg.visita || '',
        p[0], p[1], p[2], pdc[0], pdc[1], pdc[2], pml[0], pml[1], pml[2], pq[0], pq[1], pq[2],
        reg.joint6 ? JSON.stringify(reg.joint6) : null,
        reg.cuotas ? JSON.stringify(reg.cuotas) : null,
        reg.mercado || null, U.num(reg.cuota), reg.aprobado ? 1 : 0, reg.motivo || null,
        reg.prediccionVetada ? 1 : 0,
        U.num(reg.minuto), JSON.stringify(reg.metadata || {}), new Date().toISOString()
    );

    // ¿El precio REAL cambió respecto al snapshot anterior del mismo partido?
    // ESPN NO entrega ticks por minuto (verificado). En vez de AFIRMAR que las
    // cuotas son "en vivo", lo MEDIMOS: solo si dos snapshots difieren sabremos
    // que el feed se actualizó durante el partido.
    try {
        const cuotas = reg.cuotas || {};
        const tienePrecios = ['H', 'D', 'A'].every(k => Number.isFinite(Number(cuotas[k])) && Number(cuotas[k]) > 1.01);
        const anterior = db.prepare(`
            SELECT cuotas_json FROM predicciones_ia
            WHERE partido_id = ? AND id <> ? ORDER BY fecha_analisis DESC LIMIT 1
        `).get(String(reg.partidoId || ''), id);
        let cambio = 0;
        if (anterior?.cuotas_json) {
            const a = parsearCuotasJson(anterior.cuotas_json);
            cambio = ['H', 'D', 'A', 'Over25', 'Under25'].some(k =>
                Number.isFinite(Number(a[k])) && Number.isFinite(Number(cuotas[k])) &&
                Math.abs(Number(a[k]) - Number(cuotas[k])) > 1e-6) ? 1 : 0;
        }
        db.prepare(`UPDATE predicciones_ia SET precio_cambio = ?, precios_reales = ? WHERE id = ?`)
            .run(cambio, tienePrecios ? 1 : 0, id);
    } catch (e) { /* no bloquea el guardado */ }
    if (!dbOverride) fbSync()?.syncPrediccionPorId(id, db);
    return id;
}

/**
 * Corrige el snapshot de `predicciones_ia` cuando la IA veta después de que el
 * modelo ya lo había guardado. Deja `aprobado=0` y `prediccion_vetada=1` para
 * que el historial y el cierre no lo confundan con una apuesta aprobada.
 */
function marcarPrediccionVetada({ partidoId, minuto, jugada, razon = null, dbOverride = null } = {}) {
    if (!partidoId || !jugada?.mercado) return false;
    const db = dbOverride || bd();
    const min = U.num(minuto);
    try {
        const row = db.prepare(`
            SELECT id, metadata_json FROM predicciones_ia
            WHERE partido_id = ? AND minuto = ?
            ORDER BY COALESCE(fecha_analisis, fecha) DESC LIMIT 1
        `).get(String(partidoId), min);
        if (!row) return false;

        let meta = {};
        try { meta = JSON.parse(row.metadata_json || '{}') || {}; } catch (_) {}
        meta.prediccionVetada = true;
        meta.origenVeto = 'IA';
        meta.razonVeto = razon || meta.razonVeto || null;
        meta.claveJugada = jugada.clave || meta.claveJugada || null;
        meta.evEstimado = jugada.ev ?? meta.evEstimado ?? null;
        meta.probabilidadModelo = jugada.prob ?? jugada.probBruta ?? meta.probabilidadModelo ?? null;

        db.prepare(`
            UPDATE predicciones_ia
            SET aprobado = 0, prediccion_vetada = 1, mercado = ?, cuota = ?, motivo = ?, metadata_json = ?
            WHERE id = ?
        `).run(
            jugada.mercado, U.num(jugada.cuotaMercado), 'VETADO POR IA EN TIEMPO REAL',
            JSON.stringify(meta), row.id
        );
        if (!dbOverride) fbSync()?.syncPrediccionPorId(row.id, db);
        return true;
    } catch (_) {
        return false;
    }
}

/** Re-estima los parámetros de una liga con resultados REALES acumulados. */
function reestimarLiga(ligaId) {
    asegurarTablas();
    const db = bd();
    const div = divDe(ligaId);
    const a = PARAM.leerEntrenado();   // usa los hiperparámetros VALIDADOS, no defaults
    const cfg = a.config || { halflifeDias: 365, l2DC: 0.01 };

    // Histórico reciente como prior + resultados reales en vivo como evidencia nueva
    const filas = [];
    try {
        const hist = db.prepare(`
            SELECT local, visita, hg, ag, fecha FROM partidos_entrenamiento
            WHERE liga = ? ORDER BY fecha DESC LIMIT 900
        `).all(div);
        for (const r of hist) {
            const f = U.fecha(r.fecha);
            if (Number.isFinite(r.hg) && Number.isFinite(r.ag) && !Number.isNaN(f.getTime()))
                filas.push({ fecha: f, local: r.local, visita: r.visita, hg: r.hg, ag: r.ag });
        }
    } catch (e) { /* tabla aún no creada: se usa solo lo vivo */ }

    // GROUP BY partido_id: un partido con 20 snapshots cuenta UNA sola vez
    // en el MLE (si no, los partidos más monitorizados pesarían de más).
    const vivos = db.prepare(`
        SELECT local, visitante, marcador_final,
               MIN(fecha_analisis) AS fecha_analisis,
               MAX(fecha_resultado) AS fecha_resultado
        FROM predicciones_ia
        WHERE (liga = ? OR div = ?) AND y_real IS NOT NULL
        GROUP BY partido_id
    `).all(ligaId, div);
    for (const r of vivos) {
        const m = String(r.marcador_final || '').match(/(\d+)\s*-\s*(\d+)/);
        if (!m) continue;
        const f = U.fecha(r.fecha_resultado || r.fecha_analisis);
        filas.push({
            fecha: Number.isNaN(f.getTime()) ? new Date() : f,
            local: r.local, visita: r.visitante,
            hg: Number(m[1]), ag: Number(m[2])
        });
    }

    if (filas.length < 40) return { reestimado: false, motivo: `solo ${filas.length} resultados reales` };
    const L = DC.ajustarLiga(filas, { halflifeDias: cfg.halflifeDias, l2: cfg.l2DC, iteraciones: 140 });
    if (!L) return { reestimado: false, motivo: 'MLE no convergió' };

    const aciertos = db.prepare(`
        SELECT COUNT(*) AS n, SUM(CASE WHEN acierto=1 THEN 1 ELSE 0 END) AS a,
               AVG(log_loss) AS ll
        FROM predicciones_ia WHERE (liga = ? OR div = ?) AND y_real IS NOT NULL
    `).get(ligaId, div);
    const total = (aciertos?.n || 0) + filas.length;
    const tasa = total ? +((100 * ((aciertos?.a || 0) + Math.round(filas.length * 0.5)) / total)).toFixed(1) : 0;

    db.prepare(`
        INSERT INTO calibracion_algoritmo
            (liga_id, nombre_liga, total_partidos, aciertos, tasa_acierto,
             factor_local, promedio_goles, rho, log_loss_medio,
             ultima_actualizacion, ultima_reestimacion)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(liga_id) DO UPDATE SET
            total_partidos=excluded.total_partidos, aciertos=excluded.aciertos,
            tasa_acierto=excluded.tasa_acierto,
            factor_local=excluded.factor_local,
            promedio_goles=excluded.promedio_goles,
            rho=excluded.rho,
            log_loss_medio=excluded.log_loss_medio,
            ultima_actualizacion=excluded.ultima_actualizacion,
            ultima_reestimacion=excluded.ultima_reestimacion
    `).run(
        ligaId, ligaId, total, Math.round(tasa * total / 100), tasa,
        +Math.exp(L.home).toFixed(4), +(2 * Math.exp(L.mu)).toFixed(4),
        +L.rho.toFixed(4), U.finito(aciertos?.ll, null),
        new Date().toISOString(), new Date().toISOString()
    );
    fbSync()?.syncCalibracionLiga(ligaId, db);

    registrarEvento('REESTIMACION_MLE', ligaId, {
        filas: filas.length, resultadosEnVivo: vivos.length,
        factor_local: Math.exp(L.home), promedio_goles: 2 * Math.exp(L.mu), rho: L.rho
    });
    return { reestimado: true, filas: filas.length, factor_local: +Math.exp(L.home).toFixed(4), promedio_goles: +(2 * Math.exp(L.mu)).toFixed(4), rho: +L.rho.toFixed(4) };
}

/**
 * Descubre lecciones por contraste estadístico. Reemplaza las 3 lecciones
 * precargadas a mano. Exige n>=40 y una desviación >=8 pp respecto a la tasa
 * global; el peso se deriva del tamaño del efecto, no se escribe a dedo.
 */
function descubrirLecciones() {
    asegurarTablas();
    const db = bd();
    const filas = db.prepare(`
        SELECT minuto, cuota, aprobado, acierto, prob_local, prob_empate, prob_visita,
               metadata_json, y_real FROM predicciones_ia WHERE y_real IS NOT NULL
    `).all();
    if (filas.length < 60) return { descubiertas: 0, motivo: `n=${filas.length} < 60` };

    const global = filas.filter(f => f.acierto !== null).length
        ? U.media(filas.filter(f => f.acierto !== null).map(f => f.acierto)) : null;
    if (global === null) return { descubiertas: 0, motivo: 'sin aciertos registrados' };

    const patrones = [
        { nombre: 'ENTRADA_TARDIA_82', test: f => Number(f.minuto) >= 82 },
        { nombre: 'CUOTA_COMPRIMIDA_150', test: f => Number(f.cuota) > 1 && Number(f.cuota) < 1.50 },
        { nombre: 'FAVORITO_EXTREMO', test: f => Number(f.prob_local) > 0.70 || Number(f.prob_visita) > 0.70 },
        { nombre: 'MODELO_NO_APROBADO', test: f => Number(f.aprobado) === 0 }
    ];
    const lecciones = [];
    for (const p of patrones) {
        const sub = filas.filter(f => p.test(f) && f.acierto !== null);
        if (sub.length < 40) continue;
        const tasa = U.media(sub.map(f => f.acierto));
        const efecto = global - tasa;
        if (Math.abs(efecto) < 0.08) continue;
        // test binomial aproximado (z) contra la tasa global
        const se = Math.sqrt(Math.max(global * (1 - global), 1e-6) / sub.length);
        const z = Math.abs(efecto) / se;
        if (z < 1.96) continue;
        lecciones.push({
            id: `LEC_EST_${p.nombre}`,
            fecha: new Date().toISOString().slice(0, 10),
            patron: p.nombre,
            regla: `Subgrupo ${p.nombre}: tasa de acierto ${(tasa * 100).toFixed(1)}% vs ${(global * 100).toFixed(1)}% global (n=${sub.length}, z=${z.toFixed(2)}).`,
            pesoRiesgo: +U.clamp(1 + Math.abs(efecto) * 2 * Math.min(z / 3, 1.5), 1, 3).toFixed(2),
            n: sub.length,
            tasaAcierto: +(tasa * 100).toFixed(1),
            z: +z.toFixed(2),
            origen: 'DESCUBRIMIENTO_ESTADISTICO'
        });
    }
    if (lecciones.length) {
        try { memoria().registrarLeccionesDescubiertas(lecciones); } catch (e) {}
        registrarEvento('LECCIONES_DESCUBIERTAS', '*', { lecciones: lecciones.map(l => l.patron) });
    }
    return { descubiertas: lecciones.length, global: +(global * 100).toFixed(1), lecciones };
}

/** Registra el resultado REAL de un partido y dispara todo el bucle. */
function registrarResultadoReal({ partidoId, ligaId, local, visita, gL, gV, gL_HT = null, gV_HT = null, marcadorFinal, proximoGolScorer = null, dbOverride = null }) {
    if (!dbOverride) asegurarTablas();
    const db = dbOverride || bd();
    const golesL = U.num(gL), golesV = U.num(gV);
    if (golesL === null || golesV === null) return { ok: false, motivo: 'marcador inválido' };
    const y = golesL > golesV ? 0 : (golesL === golesV ? 1 : 2);
    const texto = marcadorFinal || `${golesL} - ${golesV}`;

    // Un partido puede tener MUCHOS snapshots (uno por minuto). TODOS reciben
    // el mismo marcador final, generando múltiples pares (estado en-vivo -> etiqueta).
    // Eso es exactamente el combustible que falta para entrenar el modelo en-vivo.
    const filas = db.prepare(`
        SELECT id, prob_local, prob_empate, prob_visita, mercado, aprobado,
               prediccion_vetada, y_real, metadata_json
        FROM predicciones_ia WHERE partido_id = ?
    `).all(String(partidoId));

    // Idempotencia: el centinela corre cada 45 s y los finalizados se repiten.
    if (filas.length && filas.every(f => f.y_real !== null && f.y_real !== undefined)) {
        return { ok: true, yaProcesado: true, partidoId, y, snapshots: filas.length };
    }
    if (!filas.length) {
        // Sin predicción guardada no hay par del que aprender. No se inventa.
        return { ok: true, sinPrediccion: true, partidoId, y, motivo: 'No había snapshot guardado para este partido' };
    }

    let CV = null;
    try { CV = require('./conocimiento_vivo'); } catch (e) {}

    let htL = U.num(gL_HT), htV = U.num(gV_HT);
    if ((htL === null || htV === null) && CV?.inferirMarcadorHTDeSnapshots) {
        const htInf = CV.inferirMarcadorHTDeSnapshots(db, String(partidoId), golesL, golesV);
        if (htInf) { htL = htInf.gL_HT; htV = htInf.gV_HT; }
    }

    const ahora = new Date().toISOString();
    const upd = db.prepare(`UPDATE predicciones_ia
        SET marcador_final=?, y_real=?, acierto=?, log_loss=?,
            log_loss_vivo=?, acierto_vivo=?, fecha_resultado=? WHERE id=?`);
    const loglosses = [];
    let aciertos = 0;
    for (const f of filas) {
        const p = [f.prob_local, f.prob_empate, f.prob_visita].map(v => U.finito(v, 1 / 3));
        const ll = +(-Math.log(Math.max(p[y] || 1e-9, 1e-9))).toFixed(5);
        let ac = (p.indexOf(Math.max(...p)) === y) ? 1 : 0;

        let meta = {};
        try { meta = JSON.parse(f.metadata_json || '{}'); } catch (e) {}
        const esVetada = Number(f.prediccion_vetada) === 1;
        // Las jugadas oficiales se evalúan contra su mercado. Las predicciones
        // vetadas también: queremos saber si el modelo tenía razón aunque la IA
        // no recomendara apostar.
        if ((Number(f.aprobado) === 1 || esVetada) && (meta.claveJugada || f.mercado) && CV?.evaluarJugadaReal) {
            const golesMom = meta.golesAlMomento || meta.marcador || null;
            if (CV.esJugadaYaResueltaAlEmitir && CV.esJugadaYaResueltaAlEmitir(meta.claveJugada, f.mercado, golesMom)) {
                ac = null;
            } else {
                const scorerSnap = proximoGolScorer || (CV.inferirProximoGolDeSnapshots ? CV.inferirProximoGolDeSnapshots(db, String(partidoId), golesMom) : null);
                const ev = CV.evaluarJugadaReal({
                    clave: meta.claveJugada || null,
                    mercado: f.mercado,
                    local,
                    visita,
                    gL: golesL,
                    gV: golesV,
                    gL_HT: htL,
                    gV_HT: htV,
                    golesAlMomento: golesMom,
                    proximoGolScorer: scorerSnap
                });
                if (ev === 'GANADA') ac = 1;
                else if (ev === 'PERDIDA') ac = 0;
                else if (ev === 'PUSH') ac = null;
            }
        } else if (esVetada) {
            // Sin mercado evaluable no se inventa un acierto 1X2.
            ac = null;
        }
        loglosses.push(ll); if (ac === 1) aciertos += 1;

        if (f.y_real === null || f.y_real === undefined)
            upd.run(texto, y, ac, ll, null, null, ahora, f.id);
    }
    if (!dbOverride) fbSync()?.syncPrediccionesPartido(String(partidoId), db);
    const logloss = +U.media(loglosses).toFixed(5);
    const acierto = aciertos === filas.length ? 1 : 0;

    let rating = null;
    let re = null;
    let lec = { descubiertas: 0 };
    if (!dbOverride) {
        // 1) ratings online REAL (SGD con el marcador)
        try {
            const div = divDe(ligaId);
            rating = ratings().actualizarRatings(div, local, visita, golesL, golesV);
            ratings().actualizarRatings(ligaDe(div), local, visita, golesL, golesV);
        } catch (e) { rating = { error: e.message }; }

        // 2) re-estimación MLE -> escribe factor_local / promedio_goles / rho
        re = reestimarLiga(ligaId);

        // 3) descubrimiento estadístico de lecciones
        lec = descubrirLecciones();

        registrarEvento('RESULTADO_REAL', ligaId, {
            partidoId, y, marcador: texto, logloss, acierto,
            snapshots: filas.length, reestimacion: re, lecciones: lec.descubiertas
        });
    }

    return {
        ok: true, y, logloss, acierto, snapshots: filas.length,
        reestimacion: re, lecciones: lec.descubiertas, rating
    };
}

/** Calibración DINÁMICA que consume modelo_avanzado.js. */
function obtenerCalibracionDinamica(ligaId) {
    try {
        const db = bd();
        const r = db.prepare(`SELECT * FROM calibracion_algoritmo WHERE liga_id = ?`).get(ligaId);
        if (!r || !r.ultima_reestimacion) return null;
        return {
            promedio_goles: U.finito(r.promedio_goles, null),
            factor_local: U.finito(r.factor_local, null),
            rho: U.finito(r.rho, 0),
            total_partidos: r.total_partidos,
            tasa_acierto: r.tasa_acierto,
            reestimadoEn: r.ultima_reestimacion,
            origen: 'REESTIMACION_MLE_DATOS_REALES'
        };
    } catch (e) { return null; }
}

function registrarEvento(tipo, liga, payload) {
    try {
        const fecha = new Date().toISOString();
        const payloadStr = JSON.stringify(payload);
        const info = bd().prepare(`INSERT INTO eventos_aprendizaje (fecha, tipo, liga, payload) VALUES (?,?,?,?)`)
            .run(fecha, tipo, liga, payloadStr);
        fbSync()?.syncEventoAprendizaje(info?.lastInsertRowid, { fecha, tipo, liga, payload: payloadStr });
    } catch (e) { /* no bloquea el flujo */ }
}

/**
 * Historial de pronósticos que el modelo emitió pero la IA vetó.
 * No son apuestas: sirven para medir si el modelo tenía razón.
 */
function resumenPrediccionesVetadas({ limite = 10, dbOverride = null } = {}) {
    if (!dbOverride) asegurarTablas();
    const db = dbOverride || bd();
    let filas = [];
    try {
        filas = db.prepare(`
            SELECT id, partido_id, liga, local, visitante, minuto, mercado, cuota,
                   motivo, marcador_final, acierto, y_real, metadata_json,
                   COALESCE(fecha_analisis, fecha) AS fecha
            FROM predicciones_ia
            WHERE prediccion_vetada = 1 AND mercado IS NOT NULL AND mercado <> ''
            ORDER BY COALESCE(fecha_analisis, fecha) DESC, COALESCE(minuto, 0) DESC
        `).all();
    } catch (_) {
        return { total: 0, resueltas: 0, aciertos: 0, tasaAciertoPct: null, nulas: 0, pendientes: 0, ultimas: [] };
    }

    const unicas = [];
    const vistas = new Set();
    for (const f of filas) {
        let meta = {};
        try { meta = JSON.parse(f.metadata_json || '{}') || {}; } catch (_) {}
        const mercado = f.mercado || meta.claveJugada || null;
        if (!mercado) continue;
        const k = `${f.partido_id}|${mercado}`;
        if (vistas.has(k)) continue;
        vistas.add(k);

        const resuelto = f.marcador_final !== null && f.marcador_final !== undefined && f.marcador_final !== '';
        const resultado = !resuelto
            ? 'PENDIENTE'
            : (Number(f.acierto) === 1 ? 'ACERTÓ' : (Number(f.acierto) === 0 ? 'FALLÓ' : 'NULA'));

        unicas.push({
            id: f.id,
            partidoId: f.partido_id,
            liga: f.liga,
            local: f.local,
            visita: f.visitante,
            minuto: f.minuto,
            mercado,
            clave: meta.claveJugada || null,
            cuota: f.cuota,
            marcadorFinal: f.marcador_final || null,
            resultado,
            razonVeto: meta.razonVeto || f.motivo || null,
            origenVeto: meta.origenVeto || null,
            fecha: f.fecha
        });
    }

    const resueltas = unicas.filter(x => x.resultado === 'ACERTÓ' || x.resultado === 'FALLÓ');
    const aciertos = unicas.filter(x => x.resultado === 'ACERTÓ').length;
    return {
        total: unicas.length,
        resueltas: resueltas.length,
        aciertos,
        tasaAciertoPct: resueltas.length ? +((aciertos / resueltas.length) * 100).toFixed(1) : null,
        nulas: unicas.filter(x => x.resultado === 'NULA').length,
        pendientes: unicas.filter(x => x.resultado === 'PENDIENTE').length,
        ultimas: unicas.slice(0, Math.max(1, Number(limite) || 10))
    };
}

function resumen() {
    try {
        asegurarTablas();
        const db = bd();
        const r = db.prepare(`SELECT COUNT(*) AS total,
            SUM(CASE WHEN y_real IS NOT NULL THEN 1 ELSE 0 END) AS conResultado,
            AVG(log_loss) AS logLoss,
            SUM(CASE WHEN precios_reales = 1 THEN 1 ELSE 0 END) AS conPrecioReal,
            SUM(CASE WHEN precio_cambio = 1 THEN 1 ELSE 0 END) AS cambiosPrecio
            FROM predicciones_ia`).get();
        const ev = db.prepare(`SELECT COUNT(*) AS n FROM eventos_aprendizaje`).get();
        return {
            predicciones: r?.total || 0,
            conResultadoReal: r?.conResultado || 0,
            logLossMedio: r?.logLoss ?? null,
            eventos: ev?.n || 0,
            preciosReales: {
                snapshotsConPrecioReal: r?.conPrecioReal || 0,
                snapshotsSinPrecioReal: (r?.total || 0) - (r?.conPrecioReal || 0),
                cambiosDePrecioDetectados: r?.cambiosPrecio || 0,
                esFeedEnVivoVerificado: (r?.cambiosPrecio || 0) > 0,
                nota: 'ESPN entrega línea apertura/cierre/actual, no ticks por minuto. ' +
                      'Solo se marca como "en vivo" si se MIDE un cambio de precio entre snapshots.'
            },
            ligas: Object.keys(MAPA)
        };
    } catch (e) { return { error: e.message }; }
}

module.exports = {
    MAPA, divDe, ligaDe, asegurarTablas, bootstrapRatings,
    parsearCuotasJson,
    obtenerJugadaOficialPartido,
    marcarJugadaMostradaAlUsuario,
    obtenerPartidosMostradosAlUsuario,
    guardarPrediccion, registrarResultadoReal, reestimarLiga,
    descubrirLecciones, obtenerCalibracionDinamica, registrarEvento, resumen,
    resumenPrediccionesVetadas, marcarPrediccionVetada
};
