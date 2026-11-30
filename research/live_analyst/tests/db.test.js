'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../db');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-f0-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

function matchRow(id) {
    return {
        match_id: id,
        source_fixture_id: 'fx-1',
        league_id: 'esp.1',
        league_name: 'LaLiga',
        season: '2026/27',
        kickoff_utc: '2026-01-01T00:00:00.000Z',
        home_team: 'A',
        away_team: 'B',
        status: 'live',
        ht_home: null,
        ht_away: null,
        ft90_home: null,
        ft90_away: null,
        ft_home: null,
        ft_away: null,
        first_goal_minute: null,
        last_snapshot_at: '2026-01-01T00:10:00.000Z',
        closed_at: null,
        coverage_json: null,
        created_at: '2026-01-01T00:00:00.000Z'
    };
}

function alertRow({ id, matchId = id, snapshotId, marketKey, selection, line, odds }) {
    return {
        alert_id: `alert-${id}`,
        prediction_id: `pred-${id}`,
        snapshot_id: snapshotId,
        match_id: matchId,
        league_id: 'esp.1',
        market_key: marketKey,
        selection,
        line,
        minute: 30,
        period: '1H',
        score_home: 0,
        score_away: 0,
        p_model: 0.65,
        fair_odds: 1.54,
        min_odds: 1.62,
        market_odds: odds,
        bookmaker: 'Bet365',
        edge_pct: 0.05,
        verdict: 'ENTRAR',
        confidence: 'MEDIA',
        context_json: '{}',
        reason_codes: 'test',
        model_version: 'test',
        data_quality: 'complete',
        created_at: '2026-01-01T00:10:00.000Z',
        valid_until: '2026-01-01T00:12:00.000Z',
        status: 'open',
        sent_at: '2026-01-01T00:10:00.000Z',
        send_attempts: 1,
        send_error: null,
        settled_at: null,
        settlement_basis: null,
        profit_1u: null
    };
}

async function insertAlert(conn, row) {
    await db.insertAlertIfAbsent(conn, row);
}

function snapshotRow(id, snapshotId, minute) {
    return {
        snapshot_id: snapshotId,
        match_id: id,
        league_id: 'esp.1',
        league_name: 'LaLiga',
        season: '2026/27',
        kickoff_utc: '2026-01-01T00:00:00.000Z',
        captured_at_utc: `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`,
        source_ts_utc: `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`,
        period: '1H',
        minute,
        is_final: 0,
        status: 'live',
        score_home: 0,
        score_away: 0,
        red_home: 0,
        red_away: 0,
        data_quality: 'partial',
        created_at: '2026-01-01T00:10:00.000Z'
    };
}

test('idempotencia: mismo snapshot no duplica filas ni mercados', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const id = 'm1';
        const sid = db.snapshotId(id, '1H', 10);
        await db.withTransaction(conn, async () => {
            await db.upsertMatch(conn, matchRow(id));
            await db.upsertSnapshot(conn, snapshotRow(id, sid, 10));
            await db.upsertSnapshotMarket(conn, {
                snapshot_id: sid,
                match_id: id,
                market_key: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over',
                line: 0.5,
                price: 1.8,
                bookmaker: 'Bet365',
                suspended: 0,
                implied_prob: 0.555556,
                source_ts_utc: '2026-01-01T00:10:00.000Z'
            });
        });
        await db.withTransaction(conn, async () => {
            await db.upsertMatch(conn, matchRow(id));
            await db.upsertSnapshot(conn, snapshotRow(id, sid, 10));
            await db.upsertSnapshotMarket(conn, {
                snapshot_id: sid,
                match_id: id,
                market_key: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over',
                line: 0.5,
                price: 1.9,
                bookmaker: 'Bet365',
                suspended: 0,
                implied_prob: 0.526316,
                source_ts_utc: '2026-01-01T00:10:00.000Z'
            });
        });
        const counts = await db.summary(conn);
        assert.equal(counts.matches, 1);
        assert.equal(counts.snapshots, 1);
        assert.equal(counts.markets, 1);
        const price = (await db.query(conn, 'SELECT price FROM snapshot_markets')).rows[0].price;
        assert.equal(price, 1.9);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('liquidación SQL M1/M3/M2 y void', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await db.withTransaction(conn, async () => {
            await db.upsertMatch(conn, matchRow('m3'));
            const sid = db.snapshotId('m3', '1H', 30);
            await db.upsertSnapshot(conn, snapshotRow('m3', sid, 30));
            await insertAlert(conn, alertRow({
                id: 'm3', snapshotId: sid, marketKey: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over', line: 1.5, odds: 1.9
            }));
            await insertAlert(conn, alertRow({
                id: 'm3b', matchId: 'm3', snapshotId: sid, marketKey: 'TEAM_OVER_CURRENT_PLUS_0_5',
                selection: 'home', line: 1.5, odds: 2.0
            }));
            await insertAlert(conn, alertRow({
                id: 'm3c', matchId: 'm3', snapshotId: sid, marketKey: 'HT_UNDER_0_5',
                selection: 'under', line: 0.5, odds: 1.8
            }));
            await insertAlert(conn, alertRow({
                id: 'm3d', matchId: 'm3', snapshotId: sid, marketKey: 'TEAM_OVER_CURRENT_PLUS_0_5',
                selection: 'away', line: 1.5, odds: 2.2
            }));
        });
        await db.withTransaction(conn, async () => {
            await db.settleFTAlerts(conn, 'm3', 2, 0);
            await db.settleHTAlerts(conn, 'm3', 0, 0);
            await db.voidOpenAlerts(conn, 'm3', 'test_void');
        });
        const rows = (await db.query(conn, 'SELECT alert_id, market_key, selection, status, profit_1u, settlement_basis FROM alerts ORDER BY alert_id')).rows;
        const byId = Object.fromEntries(rows.map(r => [r.alert_id, r]));
        assert.equal(byId['alert-m3'].status, 'won');
        assert.ok(Math.abs(byId['alert-m3'].profit_1u - 0.9) < 1e-9);
        assert.equal(byId['alert-m3b'].status, 'won');
        assert.ok(Math.abs(byId['alert-m3b'].profit_1u - 1.0) < 1e-9);
        assert.equal(byId['alert-m3c'].status, 'won');
        assert.ok(Math.abs(byId['alert-m3c'].profit_1u - 0.8) < 1e-9);
        assert.equal(byId['alert-m3d'].status, 'lost');
        assert.equal(byId['alert-m3d'].profit_1u, -1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('liquidación FT con ft90 null deja void', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await db.withTransaction(conn, async () => {
            await db.upsertMatch(conn, matchRow('m4'));
            const sid = db.snapshotId('m4', '1H', 30);
            await db.upsertSnapshot(conn, snapshotRow('m4', sid, 30));
            await insertAlert(conn, alertRow({
                id: 'm4', snapshotId: sid, marketKey: 'OVER_CURRENT_PLUS_0_5',
                selection: 'over', line: 1.5, odds: 1.9
            }));
        });
        await db.withTransaction(conn, async () => db.settleFTAlerts(conn, 'm4', null, null));
        const row = (await db.query(conn, 'SELECT status, profit_1u FROM alerts WHERE alert_id = ?', ['alert-m4'])).rows[0];
        assert.equal(row.status, 'void');
        assert.equal(row.profit_1u, 0);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('lock persistente impide dos dueños y se libera por owner', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        assert.equal(await db.acquireLock(conn, 'tick', 'owner-1', 60000), true);
        assert.equal(await db.acquireLock(conn, 'tick', 'owner-2', 60000), false);
        await db.releaseLock(conn, 'tick', 'owner-2');
        assert.equal(await db.acquireLock(conn, 'tick', 'owner-2', 60000), false);
        await db.releaseLock(conn, 'tick', 'owner-1');
        assert.equal(await db.acquireLock(conn, 'tick', 'owner-2', 60000), true);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('migración aditiva de columnas es idempotente en SQLite', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await conn.query('ALTER TABLE matches DROP COLUMN five_dollar_fixture_id');
        await conn.query('ALTER TABLE model_predictions DROP COLUMN reason_codes');
        await db.initSchema(conn);
        await db.initSchema(conn);
        const matchCols = (await db.query(conn, 'PRAGMA table_info(matches)')).rows.map(r => r.name);
        const predCols = (await db.query(conn, 'PRAGMA table_info(model_predictions)')).rows.map(r => r.name);
        assert.ok(matchCols.includes('five_dollar_fixture_id'));
        assert.ok(predCols.includes('reason_codes'));
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('transacción hace rollback si falla una parte', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await assert.rejects(async () => {
            await db.withTransaction(conn, async () => {
                await db.upsertMatch(conn, matchRow('m2'));
                throw new Error('fallo simulado');
            });
        }, /fallo simulado/);
        assert.equal((await db.summary(conn)).matches, 0);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
