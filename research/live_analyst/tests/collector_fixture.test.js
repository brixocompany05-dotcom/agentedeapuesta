'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../db');
const collector = require('../collector');
const fiveRaw = require('../five_dollar_raw');

const INFO = {
    partidoId: 'm-fx',
    ligaId: 'col.1',
    ligaNombre: 'Primera A',
    local: { nombre: 'Independiente Medellín', goles: 0 },
    visitante: { nombre: 'Once Caldas', goles: 0 }
};

function rawOdds() {
    return {
        bookmakers: [{
            slug: 'bet365',
            odds: {
                goal_line_half: { inplay: { line: 0.5, under: 1.8 } },
                goal_line_fixed: [{ line: 0.5, inplay: { over: 2.0 } }]
            }
        }]
    };
}

function lateFixture() {
    return {
        id: 'late-1',
        status: 'in_play',
        teams: { home: { name: 'Independiente Medellin' }, away: { name: 'Once Caldas' } }
    };
}

test('usa el ID persistido sin volver a matchear la lista live', async () => {
    let findCalls = 0;
    const res = await collector.fetchOddsForInfo(INFO, [], {
        knownFixtureId: 'fx-persisted',
        deps: {
            getOdds: async () => rawOdds(),
            findFixture: () => { findCalls++; return null; },
            bet365Odds: fiveRaw.bet365Odds
        }
    });
    assert.equal(res.source, 'persisted_id');
    assert.equal(res.fixture.id, 'fx-persisted');
    assert.ok(res.odds);
    assert.equal(findCalls, 0);
});

test('si el ID da 404, reintenta matching en la ventana late', async () => {
    let calls = 0;
    const res = await collector.fetchOddsForInfo(INFO, [], {
        knownFixtureId: 'gone',
        lateFixtures: [lateFixture()],
        deps: {
            getOdds: async (id) => {
                calls++;
                if (id === 'gone') {
                    const err = new Error('5Dollar HTTP 404');
                    err.status = 404;
                    throw err;
                }
                return rawOdds();
            },
            findFixture: fiveRaw.findFixture,
            bet365Odds: fiveRaw.bet365Odds
        }
    });
    assert.equal(calls, 2);
    assert.equal(res.source, 'late_window');
    assert.equal(res.fixture.id, 'late-1');
    assert.ok(res.odds);
});

test('feed vacío y sin match de equipos devuelven motivos concretos', async () => {
    const empty = await collector.fetchOddsForInfo(INFO, [], {});
    assert.equal(empty.error, 'empty_feed');

    const fixtures = [{
        id: 'other',
        status: 'in_play',
        teams: { home: { name: 'Atlético Nacional' }, away: { name: 'Millonarios' } }
    }];
    const miss = await collector.fetchOddsForInfo(INFO, fixtures, {});
    assert.equal(miss.error, 'no_team_match');
});

test('persist guarda five_dollar_fixture_id y no lo pisa con null', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-fx-'));
    const conn = await db.openDb(path.join(dir, 'test.sqlite'));
    try {
        const match = {
            match_id: 'm-fx-store',
            source_fixture_id: 'fx-9',
            five_dollar_fixture_id: 'fx-9',
            league_id: 'col.1',
            league_name: 'Primera A',
            season: '2026/27',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            home_team: 'Independiente Medellín',
            away_team: 'Once Caldas',
            status: 'live',
            ht_home: null,
            ht_away: null,
            ft90_home: null,
            ft90_away: null,
            ft_home: null,
            ft_away: null,
            first_goal_minute: null,
            last_snapshot_at: '2026-01-01T00:20:00.000Z',
            closed_at: null,
            coverage_json: null,
            created_at: '2026-01-01T00:00:00.000Z'
        };
        const snapshot = {
            snapshot_id: 'snap-fx-store',
            match_id: 'm-fx-store',
            league_id: 'col.1',
            league_name: 'Primera A',
            season: '2026/27',
            kickoff_utc: '2026-01-01T00:00:00.000Z',
            captured_at_utc: '2026-01-01T00:20:00.000Z',
            source_ts_utc: '2026-01-01T00:20:00.000Z',
            period: '1H',
            minute: 20,
            is_final: 0,
            status: 'live',
            score_home: 0,
            score_away: 0,
            red_home: 0,
            red_away: 0,
            data_quality: 'partial',
            created_at: '2026-01-01T00:20:00.000Z'
        };
        await collector.persist(conn, match, snapshot, []);
        assert.equal((await db.getMatch(conn, 'm-fx-store')).five_dollar_fixture_id, 'fx-9');

        const second = { ...match, five_dollar_fixture_id: null, source_fixture_id: null };
        const secondSnap = { ...snapshot, snapshot_id: 'snap-fx-store-2', minute: 21, captured_at_utc: '2026-01-01T00:21:00.000Z' };
        await collector.persist(conn, second, secondSnap, []);
        const stored = await db.getMatch(conn, 'm-fx-store');
        assert.equal(stored.five_dollar_fixture_id, 'fx-9');
        assert.equal(stored.source_fixture_id, 'fx-9');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
