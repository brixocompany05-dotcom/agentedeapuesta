'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../db');
const alerts = require('../alerts');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-f1-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

function snapshot(overrides = {}) {
    return {
        snapshot_id: 'snap-1',
        match_id: 'match-1',
        league_id: 'esp.1',
        league_name: 'LaLiga',
        period: '1H',
        minute: 27,
        score_home: 0,
        score_away: 0,
        data_quality: 'complete',
        ...overrides
    };
}

function match() {
    return {
        match_id: 'match-1',
        league_id: 'esp.1',
        league_name: 'LaLiga',
        home_team: 'Getafe',
        away_team: 'Osasuna'
    };
}

function evaluation(overrides = {}) {
    return {
        market_key: 'HT_UNDER_0_5',
        selection: 'under',
        line: 0.5,
        p_model: 0.64,
        fair_odds: 1.5625,
        min_odds: 1.640625,
        market_odds: 1.78,
        edge_pct: 0.139,
        passes_context: true,
        passes_price: true,
        verdict: 'ENTRAR',
        confidence: 'MEDIA',
        reason_codes: [],
        model_version: 'baseline-v0',
        context: {
            league_name: 'LaLiga',
            home_team: 'Getafe',
            away_team: 'Osasuna',
            xgot_home: 0.08,
            xgot_away: 0.05,
            shots_in_box_home: 0,
            shots_in_box_away: 1,
            touches_box_home: 2,
            touches_box_away: 3,
            sot_home: 0,
            sot_away: 0,
            corners_home: 1,
            corners_away: 0,
            pressure_home: -0.9,
            pressure_away: -0.4,
            dominance: -0.5,
            delta_window_min: 10,
            data_quality: 'complete'
        },
        ...overrides
    };
}

function buildAlertRow({
    marketKey = 'HT_UNDER_0_5',
    createdAt = new Date().toISOString(),
    verdict = 'ENTRAR',
    line = 0.5,
    selection = 'under'
} = {}) {
    return alerts.buildAlertRow({
        snapshot: snapshot({ snapshot_id: `snap-${marketKey}-${createdAt}-${verdict}` }),
        match: match(),
        evaluation: evaluation({ market_key: marketKey, verdict, line, selection }),
        predictionId: `pred-${marketKey}-${createdAt}-${verdict}`,
        createdAt
    });
}

async function insertAlertRow(conn, opts = {}) {
    const row = buildAlertRow(opts);
    await db.insertAlertIfAbsent(conn, row);
    return row;
}

test('formatAlert contiene [PAPER], contexto, precio y veredicto', () => {
    const row = buildAlertRow({});
    const text = alerts.formatAlert(row);
    assert.ok(text.includes('[PAPER]'));
    assert.ok(text.includes('Getafe'));
    assert.ok(text.includes('Osasuna'));
    assert.ok(text.includes('Under 0.5 goles 1T'));
    assert.ok(text.includes('CUOTA JUSTA'));
    assert.ok(text.includes('MÍNIMA'));
    assert.ok(text.includes('ACTUAL'));
    assert.ok(text.includes('VEREDICTO:'));
    assert.ok(text.includes('ENTRAR'));
    assert.ok(text.includes('Stake paper: 1u'));
});

test('formatAlert de NO ENTRAR no recomienda stake', () => {
    const row = buildAlertRow({ verdict: 'NO ENTRAR - mal precio' });
    const text = alerts.formatAlert(row);
    assert.ok(text.includes('NO ENTRAR - mal precio'));
    assert.ok(text.includes('No se apuesta'));
    assert.ok(!text.includes('Stake paper: 1u'));
});

test('checkRateLimit bloquea cooldown de 5 min', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const now = Date.now();
        await insertAlertRow(conn, { createdAt: new Date(now).toISOString() });
        const blocked = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            now: now + 60 * 1000
        });
        assert.equal(blocked.allowed, false);
        assert.equal(blocked.reason, 'cooldown');
        const allowed = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            now: now + 5 * 60 * 1000 + 1
        });
        assert.equal(allowed.allowed, true);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('checkRateLimit bloquea al llegar a 3 alerts por partido', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const now = Date.now();
        await insertAlertRow(conn, { marketKey: 'HT_UNDER_0_5', createdAt: new Date(now - 20 * 60 * 1000).toISOString() });
        await insertAlertRow(conn, { marketKey: 'OVER_CURRENT_PLUS_0_5', createdAt: new Date(now - 10 * 60 * 1000).toISOString() });
        await insertAlertRow(conn, { marketKey: 'OVER_CURRENT_PLUS_0_5', createdAt: new Date(now - 6 * 60 * 1000).toISOString() });
        const blocked = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            now
        });
        assert.equal(blocked.allowed, false);
        assert.equal(blocked.reason, 'max_alerts_per_match');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('dedupe: NO ENTRAR -> NO ENTRAR queda bloqueado', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const now = Date.now();
        await insertAlertRow(conn, {
            verdict: 'NO ENTRAR - mal precio',
            createdAt: new Date(now).toISOString()
        });
        const res = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            line: 0.5,
            selection: 'under',
            verdict: 'NO ENTRAR - mal precio',
            now: now + 60 * 1000
        });
        assert.equal(res.allowed, false);
        assert.equal(res.reason, 'duplicate_no_entrar');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('dedupe: NO ENTRAR -> ENTRAR permite el upgrade', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const now = Date.now();
        await insertAlertRow(conn, {
            verdict: 'NO ENTRAR - mal precio',
            createdAt: new Date(now).toISOString()
        });
        const res = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            line: 0.5,
            selection: 'under',
            verdict: 'ENTRAR',
            now: now + 60 * 1000
        });
        assert.equal(res.allowed, true);
        assert.equal(res.reason, 'upgrade_no_entrar_a_entrar');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('dedupe: ENTRAR -> ENTRAR queda bloqueado', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const now = Date.now();
        await insertAlertRow(conn, { verdict: 'ENTRAR', createdAt: new Date(now).toISOString() });
        const res = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            line: 0.5,
            selection: 'under',
            verdict: 'ENTRAR',
            now: now + 60 * 1000
        });
        assert.equal(res.allowed, false);
        assert.equal(res.reason, 'already_entrar');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('dedupe: ENTRAR -> NO ENTRAR queda bloqueado', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const now = Date.now();
        await insertAlertRow(conn, { verdict: 'ENTRAR', createdAt: new Date(now).toISOString() });
        const res = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            line: 0.5,
            selection: 'under',
            verdict: 'NO ENTRAR - mal precio',
            now: now + 60 * 1000
        });
        assert.equal(res.allowed, false);
        assert.equal(res.reason, 'already_entrar');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('dedupe: upgrade NO ENTRAR -> ENTRAR no lo frena el tope de 3', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const now = Date.now();
        await insertAlertRow(conn, {
            marketKey: 'OVER_CURRENT_PLUS_0_5',
            verdict: 'ENTRAR',
            createdAt: new Date(now - 20 * 60 * 1000).toISOString()
        });
        await insertAlertRow(conn, {
            marketKey: 'OVER_CURRENT_PLUS_0_5',
            verdict: 'ENTRAR',
            createdAt: new Date(now - 10 * 60 * 1000).toISOString()
        });
        await insertAlertRow(conn, {
            marketKey: 'HT_UNDER_0_5',
            verdict: 'NO ENTRAR - mal precio',
            createdAt: new Date(now - 5 * 60 * 1000).toISOString()
        });
        const res = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            line: 0.5,
            selection: 'under',
            verdict: 'ENTRAR',
            now
        });
        assert.equal(res.allowed, true);
        assert.equal(res.reason, 'upgrade_no_entrar_a_entrar');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('dry run imprime, persiste y NO llama a Telegram', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const row = await insertAlertRow(conn, {});
        let fetchCalls = 0;
        const printed = [];
        const res = await alerts.deliverAlert(conn, row, {
            dryRun: true,
            fetchImpl: async () => { fetchCalls++; return { ok: true, json: async () => ({ ok: true }) }; },
            consoleImpl: { log: (s) => printed.push(s) }
        });
        assert.equal(res.status, 'dry_run');
        assert.equal(fetchCalls, 0);
        assert.equal(printed.length, 1);
        assert.ok(printed[0].includes('[PAPER]'));
        const dbRow = await db.getAlert(conn, row.alert_id);
        assert.equal(dbRow.send_error, 'dry_run');
        assert.equal(dbRow.sent_at, null);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('envío real es idempotente', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const row = await insertAlertRow(conn, {});
        let fetchCalls = 0;
        const fetchImpl = async () => {
            fetchCalls++;
            return { ok: true, json: async () => ({ ok: true }) };
        };
        const opts = {
            dryRun: false,
            token: 'test-token',
            chatId: 'test-chat',
            fetchImpl,
            sleepImpl: async () => {}
        };
        const first = await alerts.deliverAlert(conn, row, opts);
        assert.equal(first.status, 'sent');
        assert.equal(fetchCalls, 1);
        const second = await alerts.deliverAlert(conn, row, opts);
        assert.equal(second.status, 'already_sent');
        assert.equal(fetchCalls, 1);
        const dbRow = await db.getAlert(conn, row.alert_id);
        assert.ok(dbRow.sent_at);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('envío real hace 1 intento + 3 reintentos y luego marca sent', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const row = await insertAlertRow(conn, {});
        let calls = 0;
        const fetchImpl = async () => {
            calls++;
            if (calls < 4) throw new Error('network');
            return { ok: true, json: async () => ({ ok: true }) };
        };
        const res = await alerts.deliverAlert(conn, row, {
            dryRun: false,
            token: 'test-token',
            chatId: 'test-chat',
            fetchImpl,
            sleepImpl: async () => {},
            retryDelays: [0, 0, 0]
        });
        assert.equal(res.status, 'sent');
        assert.equal(calls, 4);
        const dbRow = await db.getAlert(conn, row.alert_id);
        assert.ok(dbRow.sent_at);
        assert.equal(dbRow.send_attempts, 4);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('alerta vencida no se envía', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
        const row = await insertAlertRow(conn, { createdAt: old });
        let calls = 0;
        const res = await alerts.deliverAlert(conn, row, {
            dryRun: false,
            token: 'x',
            chatId: 'y',
            fetchImpl: async () => { calls++; return { ok: true }; },
            sleepImpl: async () => {}
        });
        assert.equal(res.status, 'expired');
        assert.equal(calls, 0);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('LA_SEND_NO_ENTRAR=0 suprime el envío pero conserva la fila', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    const prev = process.env.LA_SEND_NO_ENTRAR;
    try {
        process.env.LA_SEND_NO_ENTRAR = '0';
        const row = await insertAlertRow(conn, { verdict: 'NO ENTRAR - mal precio' });
        let calls = 0;
        const res = await alerts.deliverAlert(conn, row, {
            dryRun: false,
            token: 'x',
            chatId: 'y',
            fetchImpl: async () => { calls++; return { ok: true }; }
        });
        assert.equal(res.status, 'suppressed');
        assert.equal(calls, 0);
        const dbRow = await db.getAlert(conn, row.alert_id);
        assert.equal(dbRow.send_error, 'suppressed_no_entrar');
    } finally {
        if (prev === undefined) delete process.env.LA_SEND_NO_ENTRAR;
        else process.env.LA_SEND_NO_ENTRAR = prev;
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
