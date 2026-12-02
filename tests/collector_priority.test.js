'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const collector = require('../src/live/collector');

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

test('selectWarmCandidates captura 10-19 0-0 sin invadir hot', () => {
    const prev = process.env.LA_EXCLUDED_LEAGUES;
    process.env.LA_EXCLUDED_LEAGUES = 'chi.1';
    try {
        const events = [
            { id: 'w1', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: "12'", local: { goles: 0 }, visitante: { goles: 0 } },
            { id: 'w2', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: "25'", local: { goles: 0 }, visitante: { goles: 0 } },
            { id: 'w3', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: "14'", local: { goles: 1 }, visitante: { goles: 0 } },
            { id: 'w4', ligaId: 'chi.1', ligaNombre: 'Chile', estado: "12'", local: { goles: 0 }, visitante: { goles: 0 } }
        ];
        const selected = collector.selectWarmCandidates(events, new Set());
        assert.deepEqual(selected.map(e => e.id), ['w1']);
        assert.equal(collector.selectWarmCandidates(events, new Set(['w1'])).length, 0);
    } finally {
        if (prev === undefined) delete process.env.LA_EXCLUDED_LEAGUES;
        else process.env.LA_EXCLUDED_LEAGUES = prev;
    }
});

test('selectEligible respeta max_hot sin penalizar xG ausente', async () => {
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
        assert.equal(selected.some(e => e.id === 'm-no'), true);
        assert.equal('no_xgot' in selected[0], false);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('selectEligible prioriza 0-0 en 1H 20-35 para M2', async () => {
    const events = [
        { id: 'later', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: "60'", minuto: 60, local: { goles: 0 }, visitante: { goles: 0 } },
        { id: 'scored', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: "27'", minuto: 27, local: { goles: 1 }, visitante: { goles: 0 } },
        { id: 'm2', ligaId: 'bra.1', ligaNombre: 'Brasileirao', estado: "27'", minuto: 27, local: { goles: 0 }, visitante: { goles: 0 } }
    ];
    const selected = await collector.selectEligible(events, null, { limit: 2 });
    assert.equal(selected[0].id, 'm2');
    assert.equal(selected[0].m2_window, true);
    assert.equal(selected[1].m2_window, false);
});