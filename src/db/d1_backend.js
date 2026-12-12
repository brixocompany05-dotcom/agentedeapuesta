'use strict';

/**
 * Cloudflare D1 HTTP adapter (misma interfaz que TursoConnection).
 *
 * Usa exclusivamente LA_D1_ACCOUNT_ID / LA_D1_DATABASE_ID / LA_D1_API_TOKEN.
 * Protocolo REST: POST /accounts/{account_id}/d1/database/{database_id}/query
 * con body {sql, params} o {batch: [{sql, params}, ...]}.
 *
 * D1 REST es sin sesión: no hay BEGIN interactivo entre llamadas HTTP,
 * por lo que begin/commit/rollback son no-ops de compatibilidad y la
 * atomicidad real se obtiene con batch() (una sola petición).
 */

function buildD1QueryUrl({ accountId, databaseId } = {}) {
    const account = encodeURIComponent(String(accountId || '').trim());
    const database = encodeURIComponent(String(databaseId || '').trim());
    if (!account || !database) throw new Error('LA_D1_ACCOUNT_ID y LA_D1_DATABASE_ID son requeridos');
    return `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`;
}

function encodeD1Param(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number' || typeof value === 'string') return value;
    return JSON.stringify(value);
}

function decodeD1Entry(entry) {
    return {
        rows: Array.isArray(entry?.results) ? entry.results : [],
        changes: Number(entry?.meta?.changes ?? 0) || 0,
        lastInsertRowid: entry?.meta?.last_row_id ?? null
    };
}

class D1Connection {
    constructor({ accountId, databaseId, apiToken, fetchImpl = globalThis.fetch, timeoutMs = 12000 } = {}) {
        this.kind = 'd1';
        this.url = buildD1QueryUrl({ accountId, databaseId });
        this.token = String(apiToken || '').trim();
        if (!this.token) throw new Error('LA_D1_API_TOKEN faltante');
        this.fetchImpl = fetchImpl;
        this.timeoutMs = timeoutMs;
        this.closed = false;
        this.inTransaction = false;
        this.path = this.url;
    }

    async _request(body) {
        if (!this.fetchImpl) throw new Error('fetch no disponible para D1');
        const resp = await this.fetchImpl(this.url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${this.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(this.timeoutMs)
        });
        let json;
        try {
            json = resp ? await resp.json() : null;
        } catch (cause) {
            const error = new Error(`D1 respuesta no-JSON (HTTP ${resp ? resp.status : 'no_response'})`, { cause });
            throw error;
        }
        const apiErrors = Array.isArray(json?.errors) ? json.errors : [];
        const firstError = apiErrors.find(e => e?.message);
        if (!resp?.ok || json?.success !== true) {
            throw new Error(`D1 HTTP ${resp ? resp.status : 'no_response'}${firstError ? `: ${firstError.message}` : ''}`);
        }
        const results = Array.isArray(json.result) ? json.result : [];
        const failed = results.find(r => r && r.success === false);
        if (failed) {
            throw new Error(firstError?.message || 'D1 statement failed');
        }
        return results;
    }

    _assertOpen() {
        if (this.closed) throw new Error('D1Connection cerrada');
    }

    async query(sql, args = []) {
        this._assertOpen();
        const results = await this._request({
            sql: String(sql),
            params: (args || []).map(encodeD1Param)
        });
        return decodeD1Entry(results[0] || {});
    }

    async exec(sql) {
        this._assertOpen();
        const text = String(sql || '').trim();
        if (!text) return { rows: [], changes: 0 };
        // D1 ejecuta múltiples statements separados por ';' en una sola llamada.
        const results = await this._request({ sql: text });
        const changes = results.reduce((total, entry) => total + decodeD1Entry(entry).changes, 0);
        return { rows: [], changes };
    }

    async batch(statements, mode = 'write') {
        this._assertOpen();
        if (!['read', 'write'].includes(mode)) throw new Error('D1 batch mode inválido');
        const list = Array.isArray(statements) ? statements : [];
        if (!list.length) return { results: [], changes: 0 };
        const results = await this._request({
            batch: list.map(statement => ({
                sql: String(statement?.sql || ''),
                params: (statement?.args || []).map(encodeD1Param)
            }))
        });
        const decoded = results.map(decodeD1Entry);
        return {
            results: decoded,
            changes: decoded.reduce((total, item) => total + item.changes, 0)
        };
    }

    // Sin sesión en REST: begin/commit/rollback no hacen nada en el servidor.
    // La atomicidad debe pedirse vía batch() en una sola petición.
    async begin() {
        this._assertOpen();
        if (this.inTransaction) throw new Error('D1: transacción ya abierta');
        this.inTransaction = true;
    }

    async commit() {
        this.inTransaction = false;
    }

    async rollback() {
        this.inTransaction = false;
    }

    async close() {
        this.closed = true;
        this.inTransaction = false;
    }
}

module.exports = {
    D1Connection,
    buildD1QueryUrl,
    encodeD1Param,
    decodeD1Entry
};
