'use strict';

/**
 * Turso HTTP adapter aislado para live_analyst.
 *
 * Usa exclusivamente LA_TURSO_URL / LA_TURSO_AUTH_TOKEN.
 *
 * Protocolo: POST {url}/v2/pipeline con baton para transacciones.
 */

function normalizePipelineUrl(rawUrl) {
    const limpia = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!limpia) return null;
    let httpUrl = limpia;
    if (httpUrl.startsWith('libsql://')) httpUrl = `https://${httpUrl.slice('libsql://'.length)}`;
    else if (httpUrl.startsWith('wss://')) httpUrl = `https://${httpUrl.slice('wss://'.length)}`;
    else if (httpUrl.startsWith('ws://')) httpUrl = `http://${httpUrl.slice('ws://'.length)}`;
    if (httpUrl.endsWith('/v2/pipeline')) return httpUrl;
    return `${httpUrl}/v2/pipeline`;
}

function encodeArg(v) {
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

function decodeValue(cell) {
    if (!cell || cell.type === 'null') return null;
    if (cell.type === 'integer') {
        const n = Number(cell.value);
        return Number.isSafeInteger(n) ? n : cell.value;
    }
    if (cell.type === 'float') return Number(cell.value);
    if (cell.type === 'text') return String(cell.value);
    return cell.value ?? null;
}

function decodeResult(result) {
    const cols = Array.isArray(result?.cols) ? result.cols.map(c => c.name) : [];
    const rows = Array.isArray(result?.rows) ? result.rows.map(row => {
        const obj = {};
        for (let i = 0; i < cols.length; i++) obj[cols[i]] = decodeValue(row[i]);
        return obj;
    }) : [];
    return {
        rows,
        changes: Number(result?.affected_row_count ?? 0),
        lastInsertRowid: result?.last_insert_rowid ?? null
    };
}

/** Divide schema/statements sin romper comillas simples. */
function splitSqlStatements(sql) {
    const text = String(sql || '');
    const out = [];
    let actual = '';
    let quote = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === "'") {
            if (quote && text[i + 1] === "'") {
                actual += "''";
                i++;
                continue;
            }
            quote = !quote;
        }
        if (ch === ';' && !quote) {
            const clean = actual.trim();
            if (clean) out.push(clean);
            actual = '';
            continue;
        }
        actual += ch;
    }
    const tail = actual.trim();
    if (tail) out.push(tail);
    return out;
}

class TursoConnection {
    constructor({ url, token, fetchImpl = globalThis.fetch, timeoutMs = 12000 } = {}) {
        this.kind = 'turso';
        this.url = normalizePipelineUrl(url);
        this.token = String(token || '');
        this.fetchImpl = fetchImpl;
        this.timeoutMs = timeoutMs;
        this.baton = null;
        this.closed = false;
        this.path = this.url;
        if (!this.url) throw new Error('LA_TURSO_URL inválida');
        if (!this.token) throw new Error('LA_TURSO_AUTH_TOKEN faltante');
    }

    async _pipeline(requests, { baton = null, close = false } = {}) {
        if (!this.fetchImpl) throw new Error('fetch no disponible para Turso');
        const body = { requests };
        if (baton) body.baton = baton;
        if (close) body.requests = [...requests, { type: 'close' }];
        const resp = await this.fetchImpl(this.url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${this.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(this.timeoutMs)
        });
        if (!resp || !resp.ok) {
            const text = resp ? await resp.text().catch(() => '') : '';
            throw new Error(`Turso HTTP ${resp ? resp.status : 'no_response'}${text ? `: ${text.slice(0, 160)}` : ''}`);
        }
        const json = await resp.json();
        const results = Array.isArray(json?.results) ? json.results : [];
        const error = results.find(r => r?.type === 'error');
        if (error) throw new Error(error.error?.message || 'Turso SQL error');
        const executes = results
            .filter(r => r?.type === 'ok' && r.response?.type === 'execute')
            .map(r => decodeResult(r.response.result));
        return { baton: json?.baton || null, executes };
    }

    async batch(statements, mode = 'write') {
        if (this.closed) throw new Error('TursoConnection cerrada');
        if (!['read', 'write'].includes(mode)) throw new Error('Turso batch mode inválido');
        const requests = (Array.isArray(statements) ? statements : []).map(statement => ({
            type: 'execute',
            stmt: {
                sql: String(statement?.sql || ''),
                args: (statement?.args || []).map(encodeArg)
            }
        }));
        if (!requests.length) return { results: [], changes: 0 };
        const result = await this._pipeline(requests, { close: true });
        return {
            results: result.executes,
            changes: result.executes.reduce((total, item) => total + (Number(item.changes) || 0), 0)
        };
    }

    async query(sql, args = []) {
        if (this.closed) throw new Error('TursoConnection cerrada');
        const request = {
            type: 'execute',
            stmt: { sql: String(sql), args: (args || []).map(encodeArg) }
        };
        if (this.baton) {
            const r = await this._pipeline([request], { baton: this.baton });
            this.baton = r.baton || this.baton;
            return r.executes[0] || { rows: [], changes: 0, lastInsertRowid: null };
        }
        const r = await this._pipeline([request], { close: true });
        return r.executes[0] || { rows: [], changes: 0, lastInsertRowid: null };
    }

    async exec(sql) {
        if (this.closed) throw new Error('TursoConnection cerrada');
        const statements = splitSqlStatements(sql);
        if (!statements.length) return { rows: [], changes: 0 };
        const requests = statements.map(stmt => ({ type: 'execute', stmt: { sql: stmt } }));
        if (this.baton) {
            const r = await this._pipeline(requests, { baton: this.baton });
            this.baton = r.baton || this.baton;
            return { rows: [], changes: r.executes.reduce((n, x) => n + (x.changes || 0), 0) };
        }
        const r = await this._pipeline(requests, { close: true });
        return { rows: [], changes: r.executes.reduce((n, x) => n + (x.changes || 0), 0) };
    }

    async begin() {
        if (this.baton) throw new Error('Turso: transacción ya abierta');
        const r = await this._pipeline([{ type: 'execute', stmt: { sql: 'BEGIN' } }]);
        this.baton = r.baton;
        if (!this.baton) throw new Error('Turso no devolvió baton para BEGIN');
    }

    async commit() {
        if (!this.baton) return;
        const baton = this.baton;
        this.baton = null;
        try {
            await this._pipeline([{ type: 'execute', stmt: { sql: 'COMMIT' } }], { baton, close: true });
        } catch (err) {
            try { await this._pipeline([{ type: 'execute', stmt: { sql: 'ROLLBACK' } }], { baton, close: true }); } catch (_) {}
            throw err;
        }
    }

    async rollback() {
        if (!this.baton) return;
        const baton = this.baton;
        this.baton = null;
        try {
            await this._pipeline([{ type: 'execute', stmt: { sql: 'ROLLBACK' } }], { baton, close: true });
        } catch (_) {}
    }

    async close() {
        if (this.closed) return;
        this.closed = true;
        if (!this.baton) return;
        const baton = this.baton;
        this.baton = null;
        try {
            await this._pipeline([], { baton, close: true });
        } catch (_) {}
    }
}

module.exports = {
    TursoConnection,
    normalizePipelineUrl,
    encodeArg,
    decodeValue,
    decodeResult,
    splitSqlStatements
};
