'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const collector = require('../src/live/collector');
const ESPN = require('../src/providers/espn_cliente');
const service = require('../src/engine/service');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-prompt2-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

function matchFixture(matchId = 'm-fix') {
    return {
        match_id: matchId,
        league_id: 'eng.1',
        league_name: 'Premier League',
        season: '2026/27',
        kickoff_utc: '2026-01-01T00:00:00.000Z',
        home_team: 'Home FC',
        away_team: 'Away FC',
        status: 'live',
        created_at: '2026-01-01T00:00:00.000Z'
    };
}

function snapshotFixture(matchId, snapshotId, minute = 27) {
    return {
        snapshot_id: snapshotId,
        match_id: matchId,
        league_id: 'eng.1',
        league_name: 'Premier League',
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
        data_quality: 'complete',
        created_at: `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`
    };
}

function marketRowFixture(snapshotId, phase, marketKey, selection, line, price, bookmaker = 'Book') {
    return {
        snapshot_id: snapshotId,
        match_id: 'm-fix',
        market_key: marketKey,
        selection,
        line,
        price,
        bookmaker: phase === 'inplay' ? bookmaker : `${bookmaker}@${phase}:${line}`,
        source_bookmaker: bookmaker,
        market_phase: phase,
        derived: 0,
        suspended: 0,
        implied_prob: price ? Number((1 / price).toFixed(6)) : null,
        source_ts_utc: '2026-01-01T00:00:00.000Z'
    };
}

function evaluationFixture(overrides = {}) {
    return {
        market_key: '1X2',
        selection: 'HOME',
        line: 0,
        p_model: 0.7,
        verdict: 'NO_ALERTA',
        conviction: 'MEDIA',
        confidence: 'MEDIA',
        passes_context: 1,
        reasons: [],
        reason_codes: [],
        model_version: 'multimarket-v1',
        mode: 'live',
        context: { data_quality: 'complete' },
        ...overrides
    };
}

test('fetchLiveMatchData pide tabla solo en hot (incluirTabla = !warm)', async () => {
    const seen = [];
    const deps = {
        espn: {
            async obtenerResumenEnVivoESPN(_id, opts) {
                seen.push(opts);
                return {
                    esEnVivo: true,
                    esFinal: false,
                    estado: "27'",
                    minuto: 27,
                    ligaId: 'eng.1',
                    local: { id: 'h', nombre: 'Home FC', goles: 0, rojas: 0 },
                    visitante: { id: 'a', nombre: 'Away FC', goles: 0, rojas: 0 }
                };
            }
        }
    };
    const event = { id: 'm-fetch', ligaId: 'eng.1', ligaNombre: 'Premier League' };
    const hot = await collector.fetchLiveMatchData(event, { deps });
    assert.equal(hot.skipped, false);
    assert.equal(seen[0].incluirTabla, true);
    assert.equal(seen[0].omitirExtrasLentos, true);
    await collector.fetchLiveMatchData(event, { deps, warmOnly: true });
    assert.equal(seen[1].incluirTabla, false);
});

test('ESPN carga la tabla con incluirTabla aun omitiendo extras lentos', async () => {
    const stat = (name, value) => ({ name, value, displayValue: String(value) });
    const team = (id, name, homeAway) => ({
        id, homeAway, score: '0', team: { id, displayName: name }
    });
    const summary = {
        header: {
            league: { slug: 'test.inc-tabla', name: 'Test League' },
            competitions: [{
                date: '2026-01-01T00:00:00.000Z',
                status: { type: { state: 'in', detail: "30'" } },
                competitors: [team('h1', 'Home FC', 'home'), team('a1', 'Away FC', 'away')]
            }]
        },
        boxscore: {
            teams: [
                { team: { id: 'h1' }, statistics: [stat('possessionPct', 55), stat('totalShots', 8), stat('shotsOnTarget', 3), stat('wonCorners', 4), stat('foulsCommitted', 5)] },
                { team: { id: 'a1' }, statistics: [stat('possessionPct', 45), stat('totalShots', 5), stat('shotsOnTarget', 1), stat('wonCorners', 2), stat('foulsCommitted', 7)] }
            ]
        }
    };
    const standingsPayload = {
        children: [{
            standings: {
                entries: [
                    { team: { id: 'h1', displayName: 'Home FC' }, stats: [stat('rank', 1), stat('points', 45), stat('gamesPlayed', 20), stat('pointsFor', 60), stat('pointsAgainst', 15)] },
                    { team: { id: 'a1', displayName: 'Away FC' }, stats: [stat('rank', 18), stat('points', 10), stat('gamesPlayed', 20), stat('pointsFor', 15), stat('pointsAgainst', 45)] }
                ]
            }
        }]
    };
    const requestedUrls = [];
    const prevFetch = globalThis.fetch;
    const prevTestCtx = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    globalThis.fetch = async url => {
        requestedUrls.push(String(url));
        const payload = String(url).includes('/standings') ? standingsPayload : {};
        return { ok: true, status: 200, json: async () => payload };
    };
    try {
        const sinTabla = await ESPN.obtenerResumenEnVivoESPN('evt-tabla', {
            summaryData: summary,
            usarFiveDollar: false,
            omitirExtrasLentos: true,
            omitirAlineaciones: true
        });
        assert.equal(sinTabla.tabla.local, null);
        assert.equal(requestedUrls.filter(u => u.includes('/standings')).length, 0);

        const conTabla = await ESPN.obtenerResumenEnVivoESPN('evt-tabla', {
            summaryData: summary,
            usarFiveDollar: false,
            omitirExtrasLentos: true,
            omitirAlineaciones: true,
            incluirTabla: true
        });
        assert.ok(requestedUrls.some(u => u.includes('/standings')));
        assert.equal(conTabla.tabla.local.pointsFor, 60);
        assert.equal(conTabla.tabla.visita.pointsAgainst, 45);
    } finally {
        globalThis.fetch = prevFetch;
        if (prevTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
        else process.env.NODE_TEST_CONTEXT = prevTestCtx;
    }
});

test('alerta live ALTA con tabla cargada y passes_context correcto', async () => {
    const prevDryRun = process.env.LA_DRY_RUN;
    process.env.LA_DRY_RUN = '1';
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const markets = [];
        const addMarket = (market_key, selections, lines) => {
            for (const selection of selections) for (const line of lines) {
                // 1.55 (no 1.90): con 1.90 los picks ALTA de este fixture
                // quedaban con edge > 45% y el escudo anti-cuota corrupta
                // los bloquea correctamente como suspicious_odds_edge.
                markets.push({ market_key, selection, line, price: 1.55, bookmaker: 'TestBook', phase: 'inplay' });
            }
        };
        addMarket('1X2', ['HOME', 'DRAW', 'AWAY'], [0]);
        addMarket('DOUBLE_CHANCE', ['1X', 'X2', '12'], [0]);
        addMarket('DNB', ['HOME', 'AWAY'], [0]);
        addMarket('BTTS', ['YES', 'NO'], [0]);
        addMarket('OVER_UNDER', ['OVER', 'UNDER'], [0.5, 1.5, 2.5, 3.5]);
        addMarket('HT_UNDER_0_5', ['UNDER'], [0.5]);
        const info = {
            partidoId: 'm-alta',
            ligaId: 'eng.1',
            ligaNombre: 'Premier League',
            estado: "27'",
            esEnVivo: true,
            esFinal: false,
            minuto: 27,
            telemetriaDisponible: true,
            scoreAvailable: true,
            local: { id: 'h1', nombre: 'Strong Home', goles: 0, rojas: 0 },
            visitante: { id: 'a1', nombre: 'Weak Away', goles: 0, rojas: 0 },
            statsL: { totalShots: 12, shotsOnTarget: 5, wonCorners: 6, possessionPct: 62, dangerousAttacks: 40, shotsInsideBox: 5 },
            statsV: { totalShots: 6, shotsOnTarget: 2, wonCorners: 3, possessionPct: 38, dangerousAttacks: 20, shotsInsideBox: 2 },
            statsAvailability: { totalShots: true, shotsOnTarget: true, corners: true, possession: true, dangerousAttacks: true },
            tabla: {
                local: { gamesPlayed: 20, points: 45, pointsFor: 60, pointsAgainst: 15, rank: 1, totalEquipos: 20 },
                visita: { gamesPlayed: 20, points: 10, pointsFor: 15, pointsAgainst: 45, rank: 18, totalEquipos: 20 },
                entries: [
                    { gamesPlayed: 20, pointsFor: 60, pointsAgainst: 15 },
                    { gamesPlayed: 20, pointsFor: 15, pointsAgainst: 45 }
                ]
            },
            cuotas: { markets, esPrecioEnVivoVerificado: true, live: {}, apertura: null }
        };
        let seenOpts = null;
        const res = await collector.processLiveMatch(conn, {
            id: 'm-alta',
            ligaId: 'eng.1',
            ligaNombre: 'Premier League',
            fecha: new Date('2026-01-01T00:00:00.000Z'),
            local: { nombre: 'Strong Home', goles: 0 },
            visitante: { nombre: 'Weak Away', goles: 0 }
        }, {
            enableAi: false,
            deps: {
                espn: {
                    async obtenerResumenEnVivoESPN(_id, opts) {
                        seenOpts = opts;
                        return info;
                    }
                }
            }
        });
        assert.equal(seenOpts.incluirTabla, true);
        assert.equal(res.quality, 'complete');
        assert.ok(res.alerts >= 1, `se esperaba al menos una alerta ALTA, hubo ${res.alerts}`);
        const alertRows = (await db.query(conn,
            'SELECT conviction, confidence FROM alerts WHERE match_id = ?', ['m-alta'])).rows;
        assert.ok(alertRows.length >= 1);
        assert.ok(alertRows.every(r => r.conviction === 'ALTA'));
        const altaPred = (await db.query(conn,
            "SELECT market_key, market_odds, passes_context FROM model_predictions WHERE match_id = ? AND conviction = 'ALTA'", ['m-alta'])).rows;
        assert.ok(altaPred.length >= 1);
        assert.ok(altaPred.every(r => r.passes_context === 1));
        assert.ok(altaPred.some(r => r.market_odds === 1.55));
        const descartar = (await db.query(conn,
            "SELECT passes_context FROM model_predictions WHERE match_id = ? AND conviction = 'DESCARTAR'", ['m-alta'])).rows;
        assert.ok(descartar.length > 0);
        assert.ok(descartar.every(r => r.passes_context === 0));
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
        if (prevDryRun === undefined) delete process.env.LA_DRY_RUN;
        else process.env.LA_DRY_RUN = prevDryRun;
    }
});

test('marketIndex solo usa cuotas inplay: opening/closing no contaminan odds ni edge', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const markets = [
            marketRowFixture('snap-f2', 'opening', 'DNB', 'HOME', 0, 3.0),
            marketRowFixture('snap-f2', 'closing', 'DNB', 'HOME', 0, 2.5),
            marketRowFixture('snap-f2', 'inplay', '1X2', 'HOME', 0, 1.8)
        ];
        const evaluations = [
            evaluationFixture({ market_key: 'DNB', selection: 'HOME', line: 0, p_model: 0.8 }),
            evaluationFixture({ market_key: '1X2', selection: 'HOME', line: 0, p_model: 0.7 })
        ];
        const res = await collector.persist(conn, matchFixture(), snapshotFixture('m-fix', 'snap-f2'), {
            evaluations,
            markets
        });
        assert.equal(res.predictions, 2);
        const rows = (await db.query(conn,
            'SELECT market_key, market_odds, edge_pct, bookmaker FROM model_predictions WHERE match_id = ? ORDER BY market_key',
            ['m-fix'])).rows;
        const byMarket = Object.fromEntries(rows.map(r => [r.market_key, r]));
        assert.equal(byMarket.DNB.market_odds, null);
        assert.equal(byMarket.DNB.edge_pct, null);
        assert.equal(byMarket.DNB.bookmaker, null);
        assert.equal(byMarket['1X2'].market_odds, 1.8);
        assert.equal(byMarket['1X2'].edge_pct, 26);
        assert.equal(byMarket['1X2'].bookmaker, 'Book');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('opening/closing se escriben solo la primera vez por partido; inplay siempre', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const marketsFor = snapshotId => [
            marketRowFixture(snapshotId, 'opening', '1X2', 'HOME', 0, 2.1),
            marketRowFixture(snapshotId, 'closing', '1X2', 'HOME', 0, 2.0),
            marketRowFixture(snapshotId, 'inplay', '1X2', 'HOME', 0, 1.9)
        ];
        const first = await collector.persist(conn, matchFixture(), snapshotFixture('m-fix', 'snap-oc-1', 27), {
            markets: marketsFor('snap-oc-1')
        });
        assert.equal(first.markets, 3);
        const second = await collector.persist(conn, matchFixture(), snapshotFixture('m-fix', 'snap-oc-2', 28), {
            markets: marketsFor('snap-oc-2')
        });
        assert.equal(second.markets, 1);
        const counts = (await db.query(conn,
            'SELECT market_phase, COUNT(*) AS n FROM snapshot_markets WHERE match_id = ? GROUP BY market_phase ORDER BY market_phase',
            ['m-fix'])).rows;
        assert.deepEqual(
            Object.fromEntries(counts.map(r => [r.market_phase, r.n])),
            { closing: 1, inplay: 2, opening: 1 }
        );
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('persist omite en silencio evaluaciones ya resueltas (p 0/1 con blocked_reason)', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const evaluations = [
            evaluationFixture({
                market_key: 'OVER_UNDER', selection: 'OVER', line: 0.5, p_model: 0,
                verdict: 'NO_ALERTA', conviction: 'DESCARTAR', blocked_reason: 'line_already_reached'
            }),
            evaluationFixture({
                market_key: 'BTTS', selection: 'YES', line: 0, p_model: 1,
                verdict: 'NO_ALERTA', conviction: 'DESCARTAR', blocked_reason: 'both_teams_already_scored'
            }),
            evaluationFixture({
                market_key: 'BTTS', selection: 'NO', line: 0, p_model: 0,
                verdict: 'NO_ALERTA', conviction: 'DESCARTAR', blocked_reason: 'both_teams_already_scored'
            }),
            evaluationFixture({ market_key: '1X2', selection: 'HOME', line: 0, p_model: 0.6 })
        ];
        const res = await collector.persist(conn, matchFixture(), snapshotFixture('m-fix', 'snap-resolved'), {
            evaluations
        });
        assert.equal(res.predictions, 1);
        assert.deepEqual(res.prediction_errors, []);
        assert.equal((await db.summary(conn)).predictions, 1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('persist compacta reasons/context en filas DESCARTAR y conserva el resto', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const evaluations = [
            evaluationFixture({
                market_key: '1X2',
                selection: 'AWAY',
                line: 0,
                p_model: 0.4,
                conviction: 'DESCARTAR',
                reasons: ['motivo interno que no debe guardarse'],
                context: {
                    data_quality: 'partial',
                    sot_home: 9,
                    shots_home: 9,
                    possession_home: 88,
                    ai_applied: true,
                    p_base: 0.5,
                    extra_text: 'x'.repeat(500)
                }
            }),
            evaluationFixture({
                market_key: '1X2',
                selection: 'HOME',
                line: 0,
                p_model: 0.7,
                reasons: ['why'],
                context: { data_quality: 'complete', sot_home: 9 }
            })
        ];
        const markets = [
            marketRowFixture('snap-compact', 'inplay', '1X2', 'AWAY', 0, 2.2, 'BookX'),
            marketRowFixture('snap-compact', 'inplay', '1X2', 'HOME', 0, 2.0, 'BookY')
        ];
        await collector.persist(conn, matchFixture(), snapshotFixture('m-fix', 'snap-compact'), {
            evaluations,
            markets
        });
        const rows = (await db.query(conn,
            'SELECT selection, conviction, reasons_json, context_json FROM model_predictions WHERE match_id = ? ORDER BY selection',
            ['m-fix'])).rows;
        const bySelection = Object.fromEntries(rows.map(r => [r.selection, r]));
        assert.equal(bySelection.AWAY.reasons_json, '[]');
        assert.deepEqual(JSON.parse(bySelection.AWAY.context_json), {
            data_quality: 'partial',
            score_home: 0,
            score_away: 0,
            minute: 27,
            lambda_home: null,
            lambda_away: null,
            delta_sot_home_10: null,
            delta_sot_away_10: null,
            delta_dangerous_attacks_home_10: null,
            delta_dangerous_attacks_away_10: null,
            market_odds: 2.2,
            bookmaker: 'BookX',
            ai_applied: true
        });
        assert.equal(bySelection.HOME.reasons_json, '["why"]');
        const homeContext = JSON.parse(bySelection.HOME.context_json);
        assert.equal(homeContext.sot_home, 9);
        assert.equal(homeContext.league_name, 'Premier League');
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('persistPrematchPredictions excluye minimal y probabilidades 0/1', async () => {
    const captured = [];
    const fakeDb = {
        prematchPredictionId: db.prematchPredictionId,
        async ensureSchemaReady() {},
        async openDb() { return { close: async () => {} }; },
        async insertPrematchPredictionsBatch(_conn, rows) {
            captured.push(...rows);
            return { changes: rows.length };
        }
    };
    const pick = (market_key, selection, probability) => ({
        market_key, selection, probability, line: null, conviction: 'MEDIA'
    });
    const analyzed = [
        {
            verdict: {
                mode: 'prematch',
                match_id: 'm-minimal',
                data_quality: 'minimal',
                model_version: 'multimarket-v1',
                match: {
                    kickoff: '2026-01-02T00:00:00.000Z',
                    leagueSlug: 'eng.1',
                    home: { name: 'Home FC' },
                    away: { name: 'Away FC' }
                },
                markets: { '1X2': { HOME: pick('1X2', 'HOME', 0.5) } }
            },
            fixture: {}
        },
        {
            verdict: {
                mode: 'prematch',
                match_id: 'm-complete',
                data_quality: 'complete',
                model_version: 'multimarket-v1',
                match: {
                    kickoff: '2026-01-02T00:00:00.000Z',
                    leagueSlug: 'eng.1',
                    home: { name: 'Home FC' },
                    away: { name: 'Away FC' }
                },
                markets: {
                    '1X2': {
                        HOME: pick('1X2', 'HOME', 0),
                        DRAW: pick('1X2', 'DRAW', 1),
                        AWAY: pick('1X2', 'AWAY', 0.5)
                    }
                }
            },
            fixture: {}
        }
    ];
    const result = await service.persistPrematchPredictions(analyzed, {
        db: fakeDb,
        now: () => Date.parse('2026-01-01T00:00:00.000Z')
    });
    assert.equal(result.inserted, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].match_id, 'm-complete');
    assert.equal(captured[0].selection, 'AWAY');
    assert.equal(captured[0].probability, 0.5);
});
