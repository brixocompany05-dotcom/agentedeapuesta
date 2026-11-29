'use strict';

/**
 * SINCRONIZACIÓN CON TURSO (libSQL / SQLite EN LA NUBE)
 * =====================================================
 * Usa la API HTTP nativa de Turso (/v2/pipeline) con `fetch` de Node 22
 * (sin dependencias nativas ni compilación externa).
 *
 * Plan gratuito Turso: 5 GB de almacenamiento, 500M lecturas/mes, 10M escrituras/mes.
 * Se activa automáticamente cuando existen `TURSO_DATABASE_URL` y `TURSO_AUTH_TOKEN`.
 */

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..');
const RUTAS_JSON_SISTEMA = [
    { docId: 'conocimiento_vivo', ruta: path.join(__dirname, 'conocimiento_vivo.json') },
    { docId: 'modelo_vivo_aprendido', ruta: path.join(__dirname, 'modelo_vivo_aprendido.json') },
    { docId: 'calibracion_vivo', ruta: path.join(__dirname, 'calibracion_vivo.json') },
    { docId: 'parametros_candidato', ruta: path.join(__dirname, 'parametros_candidato.json') },
    { docId: 'analisis_calibracion', ruta: path.join(__dirname, 'analisis_calibracion.json') },
    { docId: 'ratings', ruta: path.join(RAIZ, 'ratings.json') },
    { docId: 'lineups_history', ruta: path.join(RAIZ, 'lineups_history.json') }
];

const TABLAS_SQLITE = [
    { tabla: 'observaciones_vivo', idCol: 'id' },
    { tabla: 'eventos_vivo', idCol: 'id' },
    { tabla: 'candidatos_jugadas', idCol: 'id' },
    { tabla: 'predicciones_ia', idCol: 'id' },
    { tabla: 'predicciones_previa', idCol: 'partido_id' },
    { tabla: 'decisiones_ia', idCol: 'id' },
    { tabla: 'decisiones_ia_log', idCol: 'id' },
    { tabla: 'tickets_historial', idCol: 'id' },
    { tabla: 'calibracion_algoritmo', idCol: 'liga_id' },
    { tabla: 'eventos_aprendizaje', idCol: 'id' },
    { tabla: 'partidos_monitoreados', idCol: 'id' },
    { tabla: 'conversaciones', idCol: 'id' },
    { tabla: 'memoria_usuario', idCol: 'clave' }
];

let envCargado = false;
let esquemaAsegurado = false;
let ultimoSync = { ts: null, ok: null, tabla: null, subidos: 0, error: null };

// Promesas de upsert lanzadas en fire-and-forget: /collect las drena antes de
// responder 200 para no perder escrituras si Render duerme o reinicia.
const pendientesSync = new Set();

function registrarPendienteSync(p) {
    if (!p || typeof p.then !== 'function') return p;
    pendientesSync.add(p);
    p.finally(() => { pendientesSync.delete(p); });
    return p;
}

function lanzarUpsert(tabla, rows, dbSqliteOverride = null) {
    return registrarPendienteSync(upsertFilas(tabla, rows, dbSqliteOverride).catch(() => {}));
}

async function esperarSyncTurso(timeoutMs = 15000) {
    if (!pendientesSync.size) return { ok: true, pendientes: 0, timeout: false };
    let timer = null;
    const limite = new Promise(res => { timer = setTimeout(() => res('timeout'), Math.max(0, Number(timeoutMs) || 0)); });
    const fin = Promise.allSettled([...pendientesSync]).then(() => 'done');
    const r = await Promise.race([fin, limite]);
    if (timer) clearTimeout(timer);
    return { ok: r === 'done', pendientes: pendientesSync.size, timeout: r === 'timeout' };
}

function cargarEnvLocalSiExiste() {
    if (envCargado) return;
    envCargado = true;
    try {
        const envPath = path.join(RAIZ, '.env');
        if (!fs.existsSync(envPath)) return;
        const lineas = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const linea of lineas) {
            const m = linea.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
            if (m && !process.env[m[1]]) {
                process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
            }
        }
    } catch (e) {}
}

function syncDeshabilitado() {
    return Boolean(process.env.NODE_TEST_CONTEXT) ||
        process.env.TURSO_SYNC_DISABLE === '1' ||
        process.env.FIREBASE_SYNC_DISABLE === '1';
}

function obtenerCredencialesTurso() {
    cargarEnvLocalSiExiste();
    const url = String(process.env.TURSO_DATABASE_URL || '').trim();
    const token = String(process.env.TURSO_AUTH_TOKEN || '').trim();
    return { url, token };
}

function tursoConfigurado() {
    if (syncDeshabilitado()) return false;
    const { url, token } = obtenerCredencialesTurso();
    return Boolean(url && token);
}

function estadoSync() {
    return {
        configurado: tursoConfigurado(),
        ...ultimoSync
    };
}

function normalizarUrlPipeline(rawUrl) {
    const limpia = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!limpia) return null;
    let httpUrl = limpia;
    if (httpUrl.startsWith('libsql://')) {
        httpUrl = 'https://' + httpUrl.slice('libsql://'.length);
    } else if (httpUrl.startsWith('wss://')) {
        httpUrl = 'https://' + httpUrl.slice('wss://'.length);
    } else if (httpUrl.startsWith('ws://')) {
        httpUrl = 'http://' + httpUrl.slice('ws://'.length);
    }
    if (httpUrl.endsWith('/v2/pipeline')) return httpUrl;
    return `${httpUrl}/v2/pipeline`;
}

function codificarArg(v) {
    if (v === null || v === undefined) return { type: 'null' };
    if (typeof v === 'boolean') return { type: 'integer', value: v ? '1' : '0' };
    if (typeof v === 'number') {
        if (!Number.isFinite(v)) return { type: 'null' };
        if (Number.isInteger(v)) return { type: 'integer', value: String(v) };
        return { type: 'float', value: v };
    }
    if (typeof v === 'object') return { type: 'text', value: JSON.stringify(v) };
    return { type: 'text', value: String(v) };
}

function decodificarValor(cell) {
    if (!cell || cell.type === 'null') return null;
    if (cell.type === 'integer') {
        const n = Number(cell.value);
        return Number.isSafeInteger(n) ? n : cell.value;
    }
    if (cell.type === 'float') return Number(cell.value);
    if (cell.type === 'text') return String(cell.value);
    return cell.value ?? null;
}

function decodificarResultado(result) {
    if (!result || !result.cols || !result.rows) return [];
    const cols = result.cols.map(c => c.name);
    return result.rows.map(row => {
        const obj = {};
        for (let i = 0; i < cols.length; i++) {
            obj[cols[i]] = decodificarValor(row[i]);
        }
        return obj;
    });
}

async function ejecutarPipeline(sentencias) {
    if (!tursoConfigurado()) return { ok: false, motivo: 'turso_no_configurado', resultados: [] };
    const { url, token } = obtenerCredencialesTurso();
    const endpoint = normalizarUrlPipeline(url);
    if (!endpoint) return { ok: false, motivo: 'url_invalida', resultados: [] };

    const requests = sentencias.map(s => ({
        type: 'execute',
        stmt: {
            sql: s.sql,
            args: Array.isArray(s.args) ? s.args.map(codificarArg) : []
        }
    }));
    requests.push({ type: 'close' });

    const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ requests }),
        signal: AbortSignal.timeout(12000)
    });

    if (!resp.ok) {
        const bodyTxt = await resp.text().catch(() => '');
        return { ok: false, motivo: `HTTP ${resp.status}: ${bodyTxt.slice(0, 200)}`, resultados: [] };
    }

    const json = await resp.json();
    const out = [];
    let primerError = null;
    for (const r of (json.results || [])) {
        if (r.type === 'error') {
            primerError = primerError || (r.error?.message || 'error_sql_turso');
            out.push({ ok: false, error: r.error?.message || 'error_sql_turso', rows: [] });
        } else if (r.response?.type === 'execute') {
            out.push({ ok: true, rows: decodificarResultado(r.response.result) });
        }
    }
    return { ok: !primerError, motivo: primerError, resultados: out };
}

async function ejecutarSql(sql, args = []) {
    const r = await ejecutarPipeline([{ sql, args }]);
    return {
        ok: r.ok,
        motivo: r.motivo,
        rows: r.resultados[0]?.rows || []
    };
}

function leerJsonSeguro(ruta) {
    try {
        if (!fs.existsSync(ruta)) return null;
        return JSON.parse(fs.readFileSync(ruta, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
        return null;
    }
}

function obtenerSqliteLocal() {
    const dbSqlite = require('../base_datos_quant').obtenerDB();
    try { require('./auto_alimentacion').asegurarTablas(); } catch (e) {}
    try { require('./memoria_casos').asegurarTablaObservaciones(dbSqlite); } catch (e) {}
    try { require('./previa_aprendizaje').asegurarTablaPrevia(dbSqlite); } catch (e) {}
    try { require('./auditoria_ia').asegurarTablaDecisionesIA(dbSqlite); } catch (e) {}
    return dbSqlite;
}

async function asegurarEsquemaRemoto(dbSqliteOverride = null) {
    if (!tursoConfigurado()) return { ok: false, motivo: 'turso_no_configurado' };
    if (esquemaAsegurado) return { ok: true };

    const dbSqlite = dbSqliteOverride || obtenerSqliteLocal();
    const sentencias = [
        {
            sql: `CREATE TABLE IF NOT EXISTS sistema_json (
                doc_id TEXT PRIMARY KEY,
                payload TEXT NOT NULL,
                synced_at TEXT
            )`
        }
    ];

    for (const { tabla } of TABLAS_SQLITE) {
        const meta = dbSqlite.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`).get(tabla);
        if (meta && meta.sql) {
            const ddl = meta.sql.replace(/^CREATE TABLE\s+/i, 'CREATE TABLE IF NOT EXISTS ');
            sentencias.push({ sql: ddl });
        }
    }

    const r = await ejecutarPipeline(sentencias);
    if (!r.ok) return { ok: false, motivo: r.motivo };

    // Asegurar columnas agregadas por ALTER TABLE si la tabla remota era previa
    for (const { tabla } of TABLAS_SQLITE) {
        const colsLocales = dbSqlite.prepare(`PRAGMA table_info(${tabla})`).all();
        const rCols = await ejecutarSql(`PRAGMA table_info(${tabla})`);
        if (!rCols.ok) continue;
        const existentes = new Set(rCols.rows.map(c => c.name));
        const alters = [];
        for (const col of colsLocales) {
            if (!existentes.has(col.name)) {
                const tipo = col.type || 'TEXT';
                alters.push({ sql: `ALTER TABLE ${tabla} ADD COLUMN ${col.name} ${tipo}` });
            }
        }
        if (alters.length) await ejecutarPipeline(alters);
    }

    esquemaAsegurado = true;
    return { ok: true };
}

function construirUpsert(tabla, cols, row) {
    const placeholders = cols.map(() => '?').join(',');
    const sql = `INSERT OR REPLACE INTO ${tabla} (${cols.join(',')}) VALUES (${placeholders})`;
    const args = cols.map(c => (row[c] === undefined ? null : row[c]));
    return { sql, args };
}

async function upsertFilas(tabla, rows, dbSqliteOverride = null) {
    if (!tursoConfigurado() || !Array.isArray(rows) || !rows.length) return { ok: false, subidos: 0 };
    try {
        const dbSqlite = dbSqliteOverride || obtenerSqliteLocal();
        const esc = await asegurarEsquemaRemoto(dbSqlite);
        if (esc && esc.ok === false) {
            console.error('[TURSO_SYNC] asegurarEsquemaRemoto fallo:', esc.motivo || 'desconocido');
        }
        const cols = dbSqlite.prepare(`PRAGMA table_info(${tabla})`).all().map(c => c.name);
        if (!cols.length) {
            ultimoSync = { ts: new Date().toISOString(), ok: false, tabla, subidos: 0, error: 'tabla local inexistente' };
            return { ok: false, subidos: 0 };
        }

        let subidos = 0;
        const TAM_LOTE = 80;
        for (let i = 0; i < rows.length; i += TAM_LOTE) {
            const chunk = rows.slice(i, i + TAM_LOTE);
            const sentencias = chunk.map(row => construirUpsert(tabla, cols, row));
            let r = null, ultimoError = null;
            for (let intento = 1; intento <= 3; intento++) {
                try {
                    r = await ejecutarPipeline(sentencias);
                    if (r?.ok) break;
                    ultimoError = r?.error || r?.motivo || 'pipeline no ok';
                } catch (e) {
                    ultimoError = e?.message || String(e);
                }
                if (intento < 3) await new Promise(res => setTimeout(res, 500 * intento));
            }
            if (!r?.ok) throw new Error(`${tabla}: ${ultimoError || 'sin respuesta de Turso'}`);
            subidos += chunk.length;
        }
        ultimoSync = { ts: new Date().toISOString(), ok: true, tabla, subidos, error: null };
        return { ok: true, subidos };
    } catch (e) {
        ultimoSync = { ts: new Date().toISOString(), ok: false, tabla, subidos: 0, error: e?.message || String(e) };
        console.error('[TURSO_SYNC] upsertFilas', tabla, 'fallo:', e?.message || String(e));
        return { ok: false, subidos: 0, motivo: e.message };
    }
}

async function syncSistema(docId, data) {
    if (!tursoConfigurado() || !docId || !data) return { ok: false, motivo: 'turso_no_configurado' };
    try {
        await asegurarEsquemaRemoto();
        const copia = { ...data };
        delete copia._syncedAt;
        const payload = JSON.stringify(copia);
        const syncedAt = new Date().toISOString();
        return await ejecutarSql(
            `INSERT OR REPLACE INTO sistema_json (doc_id, payload, synced_at) VALUES (?, ?, ?)`,
            [String(docId), payload, syncedAt]
        );
    } catch (e) {
        return { ok: false, motivo: e.message };
    }
}

function syncObservacionVivoRow(row) {
    if (!tursoConfigurado() || !row || !row.id) return;
    lanzarUpsert('observaciones_vivo', [row]);
}

function syncCierrePartidoObservaciones(dbSqlite, partidoId) {
    if (!tursoConfigurado() || !dbSqlite || !partidoId) return;
    try {
        const rows = dbSqlite.prepare(`SELECT * FROM observaciones_vivo WHERE partido_id = ?`).all(String(partidoId));
        if (!rows.length) return;
        lanzarUpsert('observaciones_vivo', rows, dbSqlite);
    } catch (e) {}
}

function syncPrediccionPorId(dbSqlite, id) {
    if (!tursoConfigurado() || !dbSqlite || !id) return;
    try {
        const row = dbSqlite.prepare(`SELECT * FROM predicciones_ia WHERE id = ?`).get(String(id));
        if (!row) return;
        lanzarUpsert('predicciones_ia', [row], dbSqlite);
    } catch (e) {}
}

function syncPrediccionesPartido(dbSqlite, partidoId) {
    if (!tursoConfigurado() || !dbSqlite || !partidoId) return;
    try {
        const rows = dbSqlite.prepare(`SELECT * FROM predicciones_ia WHERE partido_id = ?`).all(String(partidoId));
        if (!rows.length) return;
        lanzarUpsert('predicciones_ia', rows, dbSqlite);
    } catch (e) {}
}

function syncCandidatosPartido(dbSqlite, partidoId) {
    if (!tursoConfigurado() || !dbSqlite || !partidoId) return;
    try {
        const rows = dbSqlite.prepare(`SELECT * FROM candidatos_jugadas WHERE partido_id = ?`).all(String(partidoId));
        if (!rows.length) return;
        lanzarUpsert('candidatos_jugadas', rows, dbSqlite);
    } catch (e) {}
}

function syncCalibracionLiga(dbSqlite, ligaId) {
    if (!tursoConfigurado() || !dbSqlite || !ligaId) return;
    try {
        const row = dbSqlite.prepare(`SELECT * FROM calibracion_algoritmo WHERE liga_id = ?`).get(String(ligaId));
        if (!row) return;
        lanzarUpsert('calibracion_algoritmo', [row], dbSqlite);
    } catch (e) {}
}

function syncEventoAprendizaje(row) {
    if (!tursoConfigurado() || !row) return;
    lanzarUpsert('eventos_aprendizaje', [row]);
}

function syncConversacion(row) {
    if (!tursoConfigurado() || !row) return;
    lanzarUpsert('conversaciones', [row]);
}

function syncMemoriaUsuario(row) {
    if (!tursoConfigurado() || !row || !row.clave) return;
    lanzarUpsert('memoria_usuario', [row]);
}

async function subirTodoATurso(onLog = null) {
    if (!tursoConfigurado()) return { ok: false, motivo: 'turso_no_configurado' };
    const log = typeof onLog === 'function' ? onLog : () => {};
    const dbSqlite = obtenerSqliteLocal();

    const esc = await asegurarEsquemaRemoto(dbSqlite);
    if (!esc.ok) return { ok: false, motivo: `esquema_remoto: ${esc.motivo}` };

    let totalFilas = 0;
    const resumenTablas = {};
    for (const { tabla } of TABLAS_SQLITE) {
        let rows = [];
        try {
            rows = dbSqlite.prepare(`SELECT * FROM ${tabla}`).all();
        } catch (e) {
            resumenTablas[tabla] = { total: 0, subidos: 0, nota: e.message };
            continue;
        }
        if (!rows.length) {
            resumenTablas[tabla] = { total: 0, subidos: 0 };
            log(`- ${tabla}: 0 registros`);
            continue;
        }
        const r = await upsertFilas(tabla, rows, dbSqlite);
        resumenTablas[tabla] = { total: rows.length, subidos: r.subidos || 0 };
        totalFilas += r.subidos || 0;
        log(`+ ${tabla}: ${r.subidos || 0}/${rows.length} registros subidos a Turso`);
    }

    const resumenSistema = {};
    for (const { docId, ruta } of RUTAS_JSON_SISTEMA) {
        const json = leerJsonSeguro(ruta);
        if (!json) {
            resumenSistema[docId] = { presente: false, subido: false };
            continue;
        }
        const r = await syncSistema(docId, json);
        resumenSistema[docId] = { presente: true, subido: r.ok, motivo: r.ok ? 'ok' : r.motivo };
        if (r.ok) totalFilas += 1;
        log(`${r.ok ? '+' : '!'} sistema_json/${docId}: ${r.ok ? 'sincronizado' : r.motivo}`);
    }

    return {
        ok: true,
        motor: 'turso',
        totalSubidos: totalFilas,
        tablas: resumenTablas,
        sistema: resumenSistema
    };
}

/**
 * Descarga sistema_json (modelo ML, conocimiento_vivo, ratings) y tablas SQLite
 * desde Turso hacia el disco local al arrancar en Render.
 */
async function hidratarDesdeTurso() {
    if (!tursoConfigurado()) return { ok: false, motivo: 'turso_no_configurado' };
    const dbSqlite = obtenerSqliteLocal();

    let restauradosJson = 0;
    try {
        const rSis = await ejecutarSql(`SELECT doc_id, payload, synced_at FROM sistema_json`);
        if (rSis.ok && rSis.rows.length) {
            const mapaRutas = new Map(RUTAS_JSON_SISTEMA.map(x => [x.docId, x.ruta]));
            for (const row of rSis.rows) {
                const ruta = mapaRutas.get(row.doc_id);
                if (!ruta || !row.payload) continue;
                try {
                    const remoto = JSON.parse(row.payload);
                    const local = leerJsonSeguro(ruta);
                    const debeEscribir = !local ||
                        (remoto.validadoWalkForward && !local.validadoWalkForward) ||
                        ((remoto.observacionesTrain || 0) > (local.observacionesTrain || 0)) ||
                        (remoto.actualizadoEn && (!local.actualizadoEn || remoto.actualizadoEn > local.actualizadoEn)) ||
                        ((remoto.totalSnapshots || 0) > (local.totalSnapshots || 0));
                    if (debeEscribir) {
                        fs.mkdirSync(path.dirname(ruta), { recursive: true });
                        fs.writeFileSync(ruta, JSON.stringify(remoto, null, 2), 'utf8');
                        restauradosJson++;
                    }
                } catch (e) {}
            }
        }
    } catch (e) {}

    let restauradosFilas = 0;
    for (const { tabla } of TABLAS_SQLITE) {
        try {
            await new Promise(resolve => setImmediate(resolve));
            const cols = dbSqlite.prepare(`PRAGMA table_info(${tabla})`).all().map(c => c.name);
            if (!cols.length) continue;
            const rTab = await ejecutarSql(`SELECT * FROM ${tabla}`);
            if (!rTab.ok || !rTab.rows.length) continue;

            const placeholders = cols.map(() => '?').join(',');
            const stmt = dbSqlite.prepare(`INSERT OR REPLACE INTO ${tabla} (${cols.join(',')}) VALUES (${placeholders})`);
            dbSqlite.exec('BEGIN');
            try {
                for (const data of rTab.rows) {
                    const vals = cols.map(c => (data[c] === undefined ? null : data[c]));
                    const info = stmt.run(...vals);
                    restauradosFilas += info?.changes || 0;
                }
                dbSqlite.exec('COMMIT');
            } catch (eTx) {
                try { dbSqlite.exec('ROLLBACK'); } catch (_) {}
            }
        } catch (e) {}
    }

    return { ok: true, motor: 'turso', restauradosJson, restauradosFilas };
}

async function verificarEstadoRemoto() {
    if (!tursoConfigurado()) return { ok: false, motivo: 'turso_no_configurado' };
    const conteos = {};
    for (const { tabla } of TABLAS_SQLITE) {
        const r = await ejecutarSql(`SELECT COUNT(*) AS n FROM ${tabla}`);
        conteos[tabla] = r.ok ? (r.rows[0]?.n || 0) : null;
    }
    const rSis = await ejecutarSql(`SELECT COUNT(*) AS n FROM sistema_json`);
    conteos.sistema_json = rSis.ok ? (rSis.rows[0]?.n || 0) : null;
    return { ok: true, motor: 'turso', conteos };
}

module.exports = {
    RUTAS_JSON_SISTEMA,
    TABLAS_SQLITE,
    syncDeshabilitado,
    tursoConfigurado,
    estadoSync,
    normalizarUrlPipeline,
    codificarArg,
    decodificarValor,
    ejecutarPipeline,
    ejecutarSql,
    asegurarEsquemaRemoto,
    upsertFilas,
    syncSistema,
    syncObservacionVivoRow,
    syncCierrePartidoObservaciones,
    syncPrediccionPorId,
    syncPrediccionesPartido,
    syncCandidatosPartido,
    syncCalibracionLiga,
    syncEventoAprendizaje,
    syncConversacion,
    syncMemoriaUsuario,
    lanzarUpsert,
    registrarPendienteSync,
    esperarSyncTurso,
    pendientesSync,
    subirTodoATurso,
    hidratarDesdeTurso,
    verificarEstadoRemoto
};
