'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const alerts = require('../src/live/alerts');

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
        passes_context: true,
        verdict: 'ALERTA',
        confidence: 'ALTA',
        conviction: 'ALTA',
        reason_codes: [],
        model_version: 'multimarket-v1',
        context: {
            league_name: 'LaLiga',
            home_team: 'Getafe',
            away_team: 'Osasuna',
            score_home: 0,
            score_away: 0,
            minute: 27,
            red_cards_home: 0,
            red_cards_away: 0,
            xgot_home: 0.08,
            xgot_away: 0.05,
            shots_in_box_home: 0,
            shots_in_box_away: 1,
            touches_box_home: 2,
            touches_box_away: 3,
            sot_home: 0,
            sot_away: 0,
            dangerous_attacks_home: 19,
            dangerous_attacks_away: 11,
            delta_sot_home_10: 2,
            delta_sot_away_10: 1,
            delta_dangerous_attacks_home_10: 7,
            delta_dangerous_attacks_away_10: 2,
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
    verdict = 'ALERTA',
    line = 0.5,
    selection = 'under',
    scoreHome
} = {}) {
    const goalDelta = marketKey === 'OVER_CURRENT_PLUS_0_5' ? 0.5
        : marketKey === 'OVER_CURRENT_PLUS_1_5' ? 1.5 : null;
    return alerts.buildAlertRow({
        snapshot: snapshot({
            snapshot_id: `snap-${marketKey}-${createdAt}-${verdict}`,
            score_home: scoreHome ?? (goalDelta === null ? 0 : Number(line) - goalDelta),
            score_away: 0
        }),
        match: match(),
        evaluation: evaluation({ market_key: marketKey, verdict, line, selection }),
        predictionId: `pred-${marketKey}-${createdAt}-${verdict}`,
        createdAt
    });
}

test('alertas live persisten línea absoluta, delta y marcador inicial', () => {
    const row = buildAlertRow({
        marketKey: 'OVER_CURRENT_PLUS_1_5',
        line: 3.5,
        selection: 'over'
    });
    const context = JSON.parse(row.context_json);
    assert.equal(context.initial_goals, 2);
    assert.equal(context.goal_delta, 1.5);
    assert.equal(context.absolute_line, 3.5);
    const reconstructed = alerts.buildAlertRow({
        snapshot: snapshot({ score_home: 1, score_away: 0 }),
        match: match(),
        evaluation: evaluation({
            market_key: 'OVER_CURRENT_PLUS_1_5', selection: 'over', line: null
        }),
        predictionId: 'pred-reconstructed'
    });
    assert.equal(reconstructed.line, 2.5);
    assert.throws(() => buildAlertRow({
        marketKey: 'OVER_CURRENT_PLUS_1_5',
        line: 2.5,
        selection: 'over',
        scoreHome: 0
    }), /inconsistent with initialGoals \+ delta/);
});

async function insertAlertRow(conn, opts = {}) {
    const row = buildAlertRow(opts);
    await db.insertAlertIfAbsent(conn, row);
    return row;
}

test('formatAlert comparte el formato limpio de Telegram y no expone cuotas', () => {
    const row = buildAlertRow({});
    const previousDryRun = process.env.LA_DRY_RUN;
    process.env.LA_DRY_RUN = '1';
    let text;
    try {
        text = alerts.formatAlert(row);
    } finally {
        if (previousDryRun === undefined) delete process.env.LA_DRY_RUN;
        else process.env.LA_DRY_RUN = previousDryRun;
    }
    assert.ok(text.includes('[Modo prueba]'));
    assert.ok(!text.includes('[PAPER]'));
    assert.ok(text.includes('Getafe'));
    assert.ok(text.includes('Osasuna'));
    assert.ok(text.includes('Menos de 0.5 goles antes del descanso'));
    assert.ok(text.includes('🔥 Jugada fuerte'));
    assert.ok(text.includes('Tiros al arco'));
    assert.ok(text.includes('Ataques peligrosos'));
    assert.ok(text.includes('Últimos 10 min'));
    assert.ok(!/cuota|stake|edge|bookmaker|entrar/i.test(text));
    assert.doesNotMatch(text, /Mejor evitar|No hay datos/i);
    assert.doesNotMatch(text, /λ|\bSOT\b|\bSnapshot\b|\bbaseline-v0\b|\bGF\b|\bGA\b|\bH2H\b|\bBTTS\b|\b5PJ\b|\bDNB\b|\bALTA\b|\bMEDIA\b|Datos:|multimarket-v1|profit_1u|UTC/i);
    assert.ok(text.length <= 4096);
});

test('alert warning precedes the recommendation and missing statistics are omitted', () => {
    const row = buildAlertRow({});
    const context = JSON.parse(row.context_json);
    context.data_quality = 'partial';
    context.sot_home = null;
    context.sot_away = null;
    context.dangerous_attacks_home = null;
    context.dangerous_attacks_away = null;
    context.red_cards_home = 0;
    context.red_cards_away = 0;
    row.context_json = JSON.stringify(context);

    const text = alerts.formatAlert(row);
    assert.ok(text.indexOf('⚠️') < text.indexOf('<b>🔥 Jugada fuerte</b>'));
    assert.doesNotMatch(text, /No hay datos|Mejor evitar|sin expulsiones/i);
});

test('dedupe: máximo 1 alerta por partido+mercado+selección+línea', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const now = Date.now();
        await insertAlertRow(conn, { createdAt: new Date(now).toISOString() });
        const blocked = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            line: 0.5,
            selection: 'under'
        });
        assert.equal(blocked.allowed, false);
        assert.equal(blocked.reason, 'duplicate_market');

        const otherLine = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            line: 1.5,
            selection: 'under'
        });
        assert.equal(otherLine.allowed, true);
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
        await insertAlertRow(conn, { marketKey: 'OVER_CURRENT_PLUS_0_5', line: 2.5, selection: 'over', createdAt: new Date(now - 6 * 60 * 1000).toISOString() });
        const blocked = await alerts.checkRateLimit(conn, {
            matchId: 'match-1',
            marketKey: 'HT_UNDER_0_5',
            line: 1.5,
            selection: 'under'
        });
        assert.equal(blocked.allowed, false);
        assert.equal(blocked.reason, 'max_alerts_per_match');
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
        assert.ok(printed[0].includes('[Modo prueba]'));
        assert.ok(!printed[0].includes('[PAPER]'));
        const dbRow = await db.getAlert(conn, row.alert_id);
        assert.equal(dbRow.send_error, 'dry_run');
        assert.equal(dbRow.sent_at, null);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('deliverAlert never sends alerts from unsupported model versions', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const row = alerts.buildAlertRow({
            snapshot: snapshot(),
            match: match(),
            evaluation: evaluation({ model_version: 'legacy-test' }),
            predictionId: 'legacy-alert'
        });
        await db.insertAlertIfAbsent(conn, row);
        let fetchCalls = 0;
        const result = await alerts.deliverAlert(conn, row, {
            dryRun: false,
            token: 'test-token',
            chatId: 'test-chat',
            fetchImpl: async () => { fetchCalls++; return { ok: true, json: async () => ({ ok: true }) }; }
        });
        assert.equal(result.status, 'unsupported_model');
        assert.equal(fetchCalls, 0);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('deliverAlert never sends a non-ALTA alert', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const row = alerts.buildAlertRow({
            snapshot: snapshot(),
            match: match(),
            evaluation: evaluation({ conviction: 'MEDIA', confidence: 'MEDIA' }),
            predictionId: 'pred-media'
        });
        await db.insertAlertIfAbsent(conn, row);
        let fetchCalls = 0;
        const result = await alerts.deliverAlert(conn, row, {
            dryRun: false,
            token: 'test-token',
            chatId: 'test-chat',
            fetchImpl: async () => {
                fetchCalls++;
                return { ok: true, json: async () => ({ ok: true }) };
            }
        });
        assert.equal(result.status, 'not_high_conviction');
        assert.equal(fetchCalls, 0);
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
