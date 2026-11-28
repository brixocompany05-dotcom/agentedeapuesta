/**
 * BASE DE DATOS CUANTITATIVA PERSISTENTE (SQLITE NATIVO NODE 22)
 * Almacena memoria de conversación, perfil de usuario, calibración diaria del algoritmo,
 * partidos auditados y aprendizaje continuo sin dependencias externas.
 */

const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, 'base_datos_quant.sqlite');

let dbInstance = null;

function obtenerDB() {
    if (!dbInstance) {
        dbInstance = new DatabaseSync(DB_PATH);
        inicializarTablas(dbInstance);
    }
    return dbInstance;
}

function inicializarTablas(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS memoria_usuario (
            clave TEXT PRIMARY KEY,
            valor TEXT,
            actualizado_el TEXT
        );

        CREATE TABLE IF NOT EXISTS conversaciones (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            fecha TEXT,
            pregunta TEXT,
            partido TEXT,
            respuesta TEXT,
            motor TEXT
        );

        CREATE TABLE IF NOT EXISTS partidos_monitoreados (
            id TEXT PRIMARY KEY,
            liga TEXT,
            local TEXT,
            visitante TEXT,
            fecha TEXT,
            estado TEXT,
            marcador TEXT,
            prob_local REAL,
            prob_empate REAL,
            prob_visita REAL,
            jugada_recomendada TEXT,
            cuota REAL,
            acierto_esperado REAL,
            fecha_analisis TEXT
        );

        CREATE TABLE IF NOT EXISTS calibracion_algoritmo (
            liga_id TEXT PRIMARY KEY,
            nombre_liga TEXT,
            total_partidos INTEGER DEFAULT 0,
            aciertos INTEGER DEFAULT 0,
            tasa_acierto REAL DEFAULT 0.0,
            factor_local REAL DEFAULT 1.15,
            promedio_goles REAL DEFAULT 2.45,
            ultima_actualizacion TEXT
        );

        CREATE TABLE IF NOT EXISTS tickets_historial (
            id TEXT PRIMARY KEY,
            partido TEXT,
            mercado TEXT,
            cuota REAL,
            monto REAL,
            resultado TEXT,
            pl REAL,
            fecha TEXT
        );
    `);
    const colsTk = db.prepare(`PRAGMA table_info(tickets_historial)`).all().map(c => c.name);
    if (!colsTk.includes('origen')) db.exec(`ALTER TABLE tickets_historial ADD COLUMN origen TEXT`);
    if (!colsTk.includes('patas_json')) db.exec(`ALTER TABLE tickets_historial ADD COLUMN patas_json TEXT`);
    if (!colsTk.includes('prob_conjunta')) db.exec(`ALTER TABLE tickets_historial ADD COLUMN prob_conjunta REAL`);
    if (!colsTk.includes('ev_esperado')) db.exec(`ALTER TABLE tickets_historial ADD COLUMN ev_esperado REAL`);
    if (!colsTk.includes('stake_pct')) db.exec(`ALTER TABLE tickets_historial ADD COLUMN stake_pct REAL`);
    if (!colsTk.includes('estado')) db.exec(`ALTER TABLE tickets_historial ADD COLUMN estado TEXT DEFAULT 'PENDIENTE'`);
    if (!colsTk.includes('creado_el')) db.exec(`ALTER TABLE tickets_historial ADD COLUMN creado_el TEXT`);
    if (!colsTk.includes('cerrado_el')) db.exec(`ALTER TABLE tickets_historial ADD COLUMN cerrado_el TEXT`);

    // Tabla de eventos live: se crea al arrancar para que Turso la sincronice
    // aunque todavía no haya ocurrido ningún evento.
    try { require('./ia/esquema_eventos_vivo').asegurarTabla(db); } catch (_) {}
    // Tabla de TODOS los candidatos de jugadas (no solo la elegida).
    try { require('./ia/esquema_candidatos').asegurarTabla(db); } catch (_) {}
}

let FB_SYNC = null;
function fbSync() {
    if (!FB_SYNC) { try { FB_SYNC = require('./ia/firebase_sync'); } catch (e) {} }
    return FB_SYNC;
}

// 1. Memoria de Clave-Valor (Perfil, Preferencias, Contexto Activo)
function guardarDatoUsuario(clave, valor) {
    const db = obtenerDB();
    const valStr = typeof valor === 'object' ? JSON.stringify(valor) : String(valor);
    const ahora = new Date().toISOString();
    const stmt = db.prepare(`
        INSERT INTO memoria_usuario (clave, valor, actualizado_el)
        VALUES (?, ?, ?)
        ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor, actualizado_el = excluded.actualizado_el
    `);
    stmt.run(clave, valStr, ahora);
    fbSync()?.syncMemoriaUsuario(clave, valStr, ahora);
}

function obtenerDatoUsuario(clave, valorPorDefecto = null) {
    const db = obtenerDB();
    const stmt = db.prepare(`SELECT valor FROM memoria_usuario WHERE clave = ?`);
    const fila = stmt.get(clave);
    if (!fila) return valorPorDefecto;
    try {
        return JSON.parse(fila.valor);
    } catch (e) {
        return fila.valor;
    }
}

// 2. Historial de Conversación Persistente
function registrarInteraccion({ pregunta, partido, respuesta, motor = 'Xiaomi MiMo v2.6 Flash' }) {
    const db = obtenerDB();
    const ahora = new Date().toLocaleString('es-PE', { timeZone: 'America/Lima' });
    const stmt = db.prepare(`
        INSERT INTO conversaciones (fecha, pregunta, partido, respuesta, motor)
        VALUES (?, ?, ?, ?, ?)
    `);
    const info = stmt.run(ahora, pregunta, partido || null, respuesta, motor);
    fbSync()?.syncConversacion(info?.lastInsertRowid, {
        fecha: ahora, pregunta, partido: partido || null, respuesta, motor
    });

    if (partido) {
        guardarDatoUsuario('ultimo_partido_discutido', partido);
    }
}

function obtenerUltimasConversaciones(limite = 5) {
    const db = obtenerDB();
    const stmt = db.prepare(`
        SELECT fecha, pregunta, partido, respuesta 
        FROM conversaciones 
        ORDER BY id DESC 
        LIMIT ?
    `);
    return stmt.all(limite);
}

// 3. Alimentación y Calibración Diaria del Algoritmo
function registrarResultadoPartido({ ligaId, nombreLiga, local, visitante, gL, gV, jugadaRecomendada, acerto }) {
    const db = obtenerDB();
    const ahora = new Date().toISOString();

    const stmtSelect = db.prepare(`SELECT * FROM calibracion_algoritmo WHERE liga_id = ?`);
    let fila = stmtSelect.get(ligaId);

    let total = fila ? fila.total_partidos + 1 : 1;
    let aciertos = fila ? fila.aciertos + (acerto ? 1 : 0) : (acerto ? 1 : 0);
    let tasa = +((aciertos / total) * 100).toFixed(1);

    const stmtUpsert = db.prepare(`
        INSERT INTO calibracion_algoritmo (liga_id, nombre_liga, total_partidos, aciertos, tasa_acierto, ultima_actualizacion)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(liga_id) DO UPDATE SET
            total_partidos = excluded.total_partidos,
            aciertos = excluded.aciertos,
            tasa_acierto = excluded.tasa_acierto,
            ultima_actualizacion = excluded.ultima_actualizacion
    `);
    stmtUpsert.run(ligaId, nombreLiga, total, aciertos, tasa, ahora);
    fbSync()?.syncCalibracionLiga(ligaId, db);

    // AUTO-ALIMENTACIÓN REAL: un resultado real ya NO solo suma un contador.
    // Dispara la re-estimación por MLE de esa liga, que escribe
    // factor_local / promedio_goles / rho en la BD y por tanto CAMBIA el modelo.
    // (require perezoso para evitar un ciclo de carga con ia/auto_alimentacion)
    try {
        require('./ia/auto_alimentacion').reestimarLiga(ligaId);
    } catch (e) { /* no bloquea la liquidación */ }
}

function obtenerResumenCalibracion() {
    const db = obtenerDB();
    const stmt = db.prepare(`SELECT * FROM calibracion_algoritmo ORDER BY total_partidos DESC`);
    return stmt.all();
}

function obtenerCalibracionLiga(ligaId) {
    const db = obtenerDB();
    const stmt = db.prepare(`SELECT * FROM calibracion_algoritmo WHERE liga_id = ?`);
    return stmt.get(ligaId) || null;
}

function registrarTicketArmado(ticket, { origen = 'HOY', dbOverride = null } = {}) {
    if (!ticket || !Array.isArray(ticket.patas) || !ticket.patas.length) return null;
    if (process.env.NODE_TEST_CONTEXT && !dbOverride) return null;
    try {
        const db = dbOverride || obtenerDB();
        inicializarTablas(db);
        const patasNorm = ticket.patas.map(a => ({
            partidoId: String(a.info?.partidoId || ''),
            local: a.info?.local?.nombre || 'Local',
            visita: a.info?.visitante?.nombre || 'Visita',
            clave: a.seleccion?.jugada?.clave || null,
            mercado: a.seleccion?.jugada?.jugadaLimpia || a.seleccion?.jugada?.mercado || '-',
            cuota: Number(a.seleccion?.jugada?.cuotaMercado) || null,
            prob: Number(a.seleccion?.jugada?.prob ?? a.seleccion?.jugada?.probModelo) || null,
            golesAlMomento: a.info?.esEnVivo
                ? { local: Number(a.info.local?.goles) || 0, visita: Number(a.info.visitante?.goles) || 0 }
                : null
        })).filter(p => p.partidoId);
        if (!patasNorm.length) return null;

        const fechaDia = new Date().toISOString().slice(0, 10);
        const firma = patasNorm.map(p => `${p.partidoId}:${p.clave}`).sort().join('|');
        const id = `TK_${fechaDia}_${Buffer.from(firma).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)}`;
        const existente = db.prepare(`SELECT id FROM tickets_historial WHERE id = ?`).get(id);
        if (existente) return existente;

        const resumenPartidos = patasNorm.map(p => `${p.local} vs ${p.visita}`).join(' | ');
        const resumenMercados = patasNorm.map(p => p.mercado).join(' + ');
        const cuota = Number(ticket.cuotaTotal || ticket.stake?.cuotaTotal) || null;
        const monto = Number(ticket.stake?.montoSugerido) || 1;
        const stakePct = Number(ticket.stake?.stakePct) || 0.01;
        const probConj = Number(ticket.probConjunta) || null;
        const evEsp = Number(ticket.evConjunto ?? ticket.stake?.evConjunto) || null;
        const ahora = new Date().toISOString();

        db.prepare(`
            INSERT OR IGNORE INTO tickets_historial (
                id, partido, mercado, cuota, monto, resultado, pl, fecha,
                origen, patas_json, prob_conjunta, ev_esperado, stake_pct, estado, creado_el
            ) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, 'PENDIENTE', ?)
        `).run(
            id, resumenPartidos, resumenMercados, cuota, monto, fechaDia,
            String(origen || 'HOY'), JSON.stringify(patasNorm), probConj, evEsp, stakePct, ahora
        );
        if (!dbOverride) {
            try {
                const rowSync = db.prepare(`SELECT * FROM tickets_historial WHERE id = ?`).get(id);
                const TS = require('./ia/turso_sync');
                if (rowSync && TS.tursoConfigurado()) TS.upsertFilas('tickets_historial', [rowSync], db).catch(() => {});
            } catch (_) {}
        }
        return { id, guardado: true };
    } catch (_) {
        return null;
    }
}

function liquidarTicketsPendientes(dbOverride = null) {
    try {
        const db = dbOverride || obtenerDB();
        inicializarTablas(db);
        const pendientes = db.prepare(`SELECT * FROM tickets_historial WHERE estado = 'PENDIENTE'`).all();
        if (!pendientes.length) return 0;

        let CON = null;
        try { CON = require('./ia/conocimiento_vivo'); } catch (_) {}
        let cerrados = 0;

        for (const tk of pendientes) {
            let patas = [];
            try { patas = JSON.parse(tk.patas_json || '[]'); } catch (_) { patas = []; }
            if (!Array.isArray(patas) || !patas.length) continue;

            let factorMult = 1;
            let todasCerradas = true;
            let algunaPerdida = false;

            for (const p of patas) {
                let row = null;
                try {
                    row = db.prepare(`SELECT goles_l AS gL, goles_v AS gV, goles_l_ht AS gL_HT, goles_v_ht AS gV_HT, cerrado FROM predicciones_previa WHERE partido_id = ?`).get(p.partidoId);
                } catch (_) {}
                if (!row || row.cerrado !== 1) {
                    try {
                        const rVivo = db.prepare(`SELECT marcador_final, acierto, y_real FROM predicciones_ia WHERE partido_id = ? AND y_real IS NOT NULL ORDER BY id DESC LIMIT 1`).get(p.partidoId);
                        if (rVivo && rVivo.marcador_final) {
                            const m = String(rVivo.marcador_final).match(/(\d+)\s*-\s*(\d+)/);
                            if (m) row = { gL: Number(m[1]), gV: Number(m[2]), gL_HT: null, gV_HT: null, cerrado: 1 };
                        }
                    } catch (_) {}
                }
                if (!row || row.cerrado !== 1 || !Number.isFinite(Number(row.gL)) || !Number.isFinite(Number(row.gV))) {
                    todasCerradas = false;
                    continue;
                }
                const ev = CON?.evaluarJugadaReal
                    ? CON.evaluarJugadaReal({
                        clave: p.clave,
                        mercado: p.mercado,
                        local: p.local,
                        visita: p.visita,
                        gL: Number(row.gL),
                        gV: Number(row.gV),
                        gL_HT: row.gL_HT,
                        gV_HT: row.gV_HT,
                        golesAlMomento: p.golesAlMomento
                    })
                    : null;

                const cPata = Number(p.cuota) > 1.01 ? Number(p.cuota) : 1.70;
                if (ev === 'PERDIDA') {
                    algunaPerdida = true;
                    factorMult = 0;
                    break;
                } else if (ev === 'GANADA') {
                    factorMult *= cPata;
                } else if (ev === 'MEDIA_GANADA') {
                    factorMult *= (1 + (cPata - 1) * 0.5);
                } else if (ev === 'MEDIA_PERDIDA') {
                    factorMult *= 0.5;
                } else if (ev === 'PUSH') {
                    factorMult *= 1;
                } else {
                    todasCerradas = false;
                }
            }

            if (!algunaPerdida && !todasCerradas) continue;

            const monto = Number(tk.monto) > 0 ? Number(tk.monto) : 1;
            const pl = +(monto * (factorMult - 1)).toFixed(2);
            const resTxt = factorMult === 0 ? 'PERDIDA' : (Math.abs(factorMult - 1) < 1e-4 ? 'PUSH' : (factorMult > 1 ? 'GANADA' : 'MEDIA_PERDIDA'));
            const cerradoEl = new Date().toISOString();
            db.prepare(`
                UPDATE tickets_historial
                SET resultado = ?, pl = ?, estado = 'CERRADO', cerrado_el = ?
                WHERE id = ?
            `).run(resTxt, pl, cerradoEl, tk.id);
            if (!dbOverride) {
                try {
                    const rowSync = db.prepare(`SELECT * FROM tickets_historial WHERE id = ?`).get(tk.id);
                    const TS = require('./ia/turso_sync');
                    if (rowSync && TS.tursoConfigurado()) TS.upsertFilas('tickets_historial', [rowSync], db).catch(() => {});
                } catch (_) {}
            }
            cerrados++;
        }
        return cerrados;
    } catch (_) {
        return 0;
    }
}

function obtenerResumenTickets(limite = 10, dbOverride = null) {
    try {
        const db = dbOverride || obtenerDB();
        inicializarTablas(db);
        const cerrados = db.prepare(`SELECT * FROM tickets_historial WHERE estado = 'CERRADO' ORDER BY cerrado_el DESC, fecha DESC LIMIT ?`).all(limite);
        const enCurso = db.prepare(`SELECT * FROM tickets_historial WHERE estado = 'PENDIENTE' ORDER BY creado_el DESC LIMIT ?`).all(limite);
        const allClosed = db.prepare(`SELECT resultado, pl, monto FROM tickets_historial WHERE estado = 'CERRADO'`).all();
        let ganados = 0, perdidos = 0, push = 0, plTotal = 0, stakedTotal = 0;
        for (const r of allClosed) {
            if (r.resultado === 'GANADA') ganados++;
            else if (r.resultado === 'PUSH') push++;
            else perdidos++;
            plTotal += Number(r.pl) || 0;
            stakedTotal += Number(r.monto) || 0;
        }
        return {
            totales: {
                ganados,
                perdidos,
                push,
                pendientes: enCurso.length,
                plTotal: +plTotal.toFixed(2),
                stakedTotal: +stakedTotal.toFixed(2),
                roiPct: stakedTotal > 0 ? +((plTotal / stakedTotal) * 100).toFixed(1) : 0
            },
            ultimos: cerrados,
            enCurso
        };
    } catch (_) {
        return { totales: { ganados: 0, perdidos: 0, push: 0, pendientes: 0, plTotal: 0, stakedTotal: 0, roiPct: 0 }, ultimos: [], enCurso: [] };
    }
}

module.exports = {
    obtenerDB,
    guardarDatoUsuario,
    obtenerDatoUsuario,
    registrarInteraccion,
    obtenerUltimasConversaciones,
    registrarResultadoPartido,
    obtenerResumenCalibracion,
    obtenerCalibracionLiga,
    registrarTicketArmado,
    liquidarTicketsPendientes,
    obtenerResumenTickets
};
