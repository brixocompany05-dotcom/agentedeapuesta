'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../db');
const collector = require('../collector');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-priority-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

function matchRow(matchId) {
    return {
        match_id: matchId,
        league_id: 'bra.1',
        league_name: 'Brasileirao',
        kickoff_utc: '2026-01-01T00:00:00.000Z',
        home_team: 'Home',
        away_team: 'Away',
        status: 'live',
        created_at: '2026-01-01T00:00:00.000Z'
    };
}

function snapshotRow(matchId, minute, xgotHome = null, xgotAway = null) {
    const iso = `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
    return {
        snapshot_id: `${matchId}-${minute}`,
        match_id: matchId,
        league_id: 'bra.1',
        league_name: 'Brasileirao',
        kickoff_utc: '2026-01-01T00:00:00.000Z',
        captured_at_utc: iso,
        source_ts_utc: iso,
        period: '1H',
        minute,
        status: 'live',
        score_home: 0,
        score_away: 0,
        red_home: 0,
        red_away: 0,
        xgot_home: xgotHome,
        xgot_away: xgotAway,
        data_quality: 'partial',
        created_at: iso
    };
}

test('LA_EXCLUDED_LEAGUES excluye la liga configurada', () => {
    const prev = process.env.LA_EXCLUDED_LEAGUES;
    try {
        process.env.LA_EXCLUDED_LEAGUES = 'chi.1';
        assert.equal(collector.isExcluded({ ligaId: 'chi.1', ligaNombre: 'Chile' }), true);
        assert.equal(collector.isExcluded({ ligaId: 'bra.1', ligaNombre: 'Brasil' }), false);
    } finally {
        if (prev === undefined) delete process.env.LA_EXCLUDED_LEAGUES;
        else process.env.LA_EXCLUDED_LEAGUES = prev;
    }
});

test('isNoXgot exige 3 snapshots consecutivos y minuto > 15', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await db.upsertMatch(conn, matchRow('m-no'));
        for (const m of [16, 18, 20]) await db.upsertSnapshot(conn, snapshotRow('m-no', m));
        assert.equal(await collector.isNoXgot(conn, 'm-no'), true);

        await db.upsertMatch(conn, matchRow('m-two'));
        for (const m of [18, 20]) await db.upsertSnapshot(conn, snapshotRow('m-two', m));
        assert.equal(await collector.isNoXgot(conn, 'm-two'), false);

        await db.upsertMatch(conn, matchRow('m-xgot'));
        await db.upsertSnapshot(conn, snapshotRow('m-xgot', 16, 0.1, 0.1));
        await db.upsertSnapshot(conn, snapshotRow('m-xgot', 18));
        await db.upsertSnapshot(conn, snapshotRow('m-xgot', 20));
        assert.equal(await collector.isNoXgot(conn, 'm-xgot'), false);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('selectEligible deja no_xgot al final y libera slot max_hot', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        await db.upsertMatch(conn, matchRow('m-no'));
        for (const m of [16, 18, 20]) await db.upsertSnapshot(conn, snapshotRow('m-no', m));

        const events = [
            { id: 'm-no', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: '20' },
            { id: 'n1', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: '20' },
            { id: 'n2', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: '20' },
            { id: 'n3', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: '20' },
            { id: 'n4', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: '20' }
        ];
        const selected = await collector.selectEligible(events, conn);
        assert.equal(selected.length, 4);
        assert.equal(selected.some(e => e.id === 'm-no'), false);

        const two = await collector.selectEligible([
            events[0],
            { id: 'n5', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: '20' }
        ], conn);
        assert.equal(two[0].id, 'n5');
        assert.equal(two[1].id, 'm-no');
        assert.equal(two[1].no_xgot, true);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
