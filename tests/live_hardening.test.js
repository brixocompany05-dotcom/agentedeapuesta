'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('../src/db/db');
const collector = require('../src/live/collector');
const metrics = require('../src/live/metrics');
const model = require('../src/live/model_baseline');
const alerts = require('../src/live/alerts');

function tempDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-hardening-'));
    return { dir, file: path.join(dir, 'test.sqlite') };
}

function event(id = 'm-fix') {
    return {
        id,
        ligaId: 'col.1',
        ligaNombre: 'Primera A',
        fecha: new Date('2026-01-01T00:00:00.000Z'),
        local: { nombre: 'Independiente Medellín', goles: 0 },
        visitante: { nombre: 'Once Caldas', goles: 0 }
    };
}

function infoLive(overrides = {}) {
    return {
        partidoId: 'm-fix',
        ligaId: 'col.1',
        ligaNombre: 'Primera A',
        estado: "27'",
        esEnVivo: true,
        esFinal: false,
        minuto: 27,
        local: { nombre: 'Independiente Medellín', goles: 0, rojas: 0 },
        visitante: { nombre: 'Once Caldas', goles: 0, rojas: 0 },
        statsL: { totalShots: 0, shotsOnTarget: 0, wonCorners: 0, possessionPct: 50 },
        statsV: { totalShots: 0, shotsOnTarget: 0, wonCorners: 0, possessionPct: 50 },
        telemetriaDisponible: false,
        contextoVivo: {},
        ...overrides
    };
}

test('telemetriaDisponible=false: boxscore vacío no inventa stats ni alerta M2', async () => {
    const info = infoLive();
    const match = collector.matchRowFromInfo(info, event());
    const current = collector.snapshotRowFromInfo(info, match, null);

    assert.equal(current.shots_home, null);
    assert.equal(current.shots_away, null);
    assert.equal(current.sot_home, null);
    assert.equal(current.sot_away, null);
    assert.equal(current.corners_home, null);
    assert.equal(current.corners_away, null);
    assert.equal(current.telemetria_disponible, 0);

    const baseline = collector.snapshotRowFromInfo(info, match, null);
    const tBase = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    baseline.captured_at_utc = tBase;
    baseline.source_ts_utc = tBase;

    const delta = metrics.computeDeltas(current, baseline);
    assert.equal(delta.delta_quality, 'stats_missing');

    const pressure = metrics.computePressureTiered(delta);
    assert.equal(pressure.pressure_source, 'none');
    assert.equal(pressure.pressure_home, null);
    assert.equal(pressure.pressure_away, null);

    Object.assign(current, delta, {
        pressure_home: pressure.pressure_home,
        pressure_away: pressure.pressure_away,
        pressure_source: pressure.pressure_source,
        pressure_source_home: pressure.pressure_source_home,
        pressure_source_away: pressure.pressure_source_away,
        data_quality: 'missing'
    });

    const out = model.evaluateSnapshot(current);
    const m2 = out.find(x => x.market_key === 'HT_UNDER_0_5');
    assert.ok(m2);
    assert.equal(m2.verdict, 'NO_ALERTA');
    assert.equal(m2.is_diagnostic, true);
    assert.ok(out.every(e => e.verdict !== 'ALERTA'));
});

test('fotmob_xg sin boxscore ESPN pasa hasRequiredStats', () => {
    const row = {
        xgot_home: null, xgot_away: null,
        xg_home: 0.5, xg_away: 0.4,
        shots_in_box_home: 2, shots_in_box_away: 1,
        touches_box_home: 5, touches_box_away: 4,
        sot_home: 2, sot_away: 1,
        shots_home: null, shots_away: null,
        corners_home: null, corners_away: null,
        telemetria_disponible: 0
    };
    assert.equal(metrics.hasCoreStats(row), false);
    assert.equal(metrics.hasFotMobXgStats(row), true);
    assert.equal(metrics.hasEspnFallbackStats(row), false);
    assert.equal(metrics.hasRequiredStats(row), true);
});

function mixedTierSnapshot(sources) {
    return {
        snapshot_id: 's-mixed', match_id: 'm-mixed', league_id: 'col.1',
        period: '1H', minute: 30, score_home: 0, score_away: 0,
        red_home: 0, red_away: 0, delta_quality: 'exact', delta_window_min: 10,
        delta_espn_xg_text_home_10: 0.4, delta_espn_xg_text_away_10: 0.2,
        delta_espn_shots_in_box_home_10: 2, delta_espn_shots_in_box_away_10: 1,
        delta_xgot_home_10: null, delta_xgot_away_10: null,
        delta_xg_home_10: null, delta_xg_away_10: null,
        delta_shots_in_box_home_10: null, delta_shots_in_box_away_10: null,
        delta_touches_box_home_10: null, delta_touches_box_away_10: null,
        // Volumen bajo: con gates de boxscore M1 no debe alertar.
        delta_sot_home_10: 0, delta_sot_away_10: 0,
        delta_shots_home_10: 1, delta_shots_away_10: 1,
        delta_corners_home_10: 0, delta_corners_away_10: 0,
        delta_big_chances_home_10: 0, delta_big_chances_away_10: 0,
        delta_espn_big_chances_home_10: null, delta_espn_big_chances_away_10: null,
        sot_home: 0, sot_away: 0, shots_home: 1, shots_away: 1,
        xgot_home: null, xgot_away: null,
        shots_in_box_home: 2, shots_in_box_away: 1,
        corners_home: 0, corners_away: 0,
        pressure_home: 1.2, pressure_away: 0.1,
        pressure_source: sources.tier,
        pressure_source_home: sources.home,
        pressure_source_away: sources.away,
        data_quality: 'partial', recent_goal_or_red: false
    };
}

test('mezcla texto+boxscore usa gates SOT/tiros; texto puro usa xG de área', () => {
    // Mezcla: un lado sin xG por commentary => gates de boxscore.
    const mixed = model.evaluateSnapshot(mixedTierSnapshot({
        tier: 'espn_fallback',
        home: 'espn_fallback_text',
        away: 'espn_fallback'
    })).find(x => x.market_key === 'OVER_CURRENT_PLUS_0_5');
    assert.ok(mixed);
    assert.equal(mixed.verdict, 'NO_ALERTA');

    // Ambos lados con texto: xG+área completos => gates normales y alerta.
    const pureText = model.evaluateSnapshot(mixedTierSnapshot({
        tier: 'espn_fallback_text',
        home: 'espn_fallback_text',
        away: 'espn_fallback_text'
    })).find(x => x.market_key === 'OVER_CURRENT_PLUS_0_5');
    assert.equal(pureText.verdict, 'ALERTA');
});

test('espn_big_chances no duplica palos ni penal errado', () => {
    const info = infoLive({
        telemetriaDisponible: true,
        statsL: { totalShots: 3, shotsOnTarget: 1, wonCorners: 2, possessionPct: 55 },
        statsV: { totalShots: 2, shotsOnTarget: 0, wonCorners: 1, possessionPct: 45 },
        contextoVivo: {
            tieneComentario: true,
            xgShotL: 0.35, xgShotV: 0.10,
            ocasionClaraL: 2, ocasionClaraV: 0,
            palosL: 1, palosV: 0,
            penalErradoL: 1, penalErradoV: 0,
            tirosAreaL: 1, tirosAreaV: 0
        }
    });
    const match = collector.matchRowFromInfo(info, event());
    const snap = collector.snapshotRowFromInfo(info, match, null);
    // ESPN ya cuenta palo/penal errado dentro de ocasionClara: 2, no 2+1+1.
    assert.equal(snap.espn_big_chances_home, 2);
    assert.equal(snap.espn_big_chances_away, 0);
    assert.equal(snap.espn_shots_in_box_home, 3);
});

test('persist merge preserva closed_at ya guardado', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    try {
        const ev = event();
        const infoFinal = infoLive({
            esFinal: true,
            estado: 'FT',
            minuto: 90,
            local: { nombre: 'Independiente Medellín', goles: 1, rojas: 0 },
            visitante: { nombre: 'Once Caldas', goles: 1, rojas: 0 }
        });
        const matchFinal = collector.matchRowFromInfo(infoFinal, ev);
        const snapFinal = collector.snapshotRowFromInfo(infoFinal, matchFinal, null);
        await collector.persist(conn, matchFinal, snapFinal, {});
        const closedAt = (await db.getMatch(conn, 'm-fix')).closed_at;
        assert.ok(closedAt);

        const infoLive2 = infoLive({ minuto: 80, estado: "80'" });
        const matchLive = collector.matchRowFromInfo(infoLive2, ev);
        assert.equal(matchLive.closed_at, null);
        const snapLive = collector.snapshotRowFromInfo(infoLive2, matchLive, null);
        snapLive.minute = 80;
        snapLive.period = '2H';
        await collector.persist(conn, matchLive, snapLive, {});

        const after = await db.getMatch(conn, 'm-fix');
        assert.equal(after.closed_at, closedAt);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function alertRow(id, createdAt) {
    const future = new Date(Date.now() + 60 * 1000).toISOString();
    return {
        alert_id: id,
        prediction_id: `pred-${id}`,
        snapshot_id: `snap-${id}`,
        match_id: 'm-fix',
        league_id: 'col.1',
        market_key: 'HT_UNDER_0_5',
        selection: 'under',
        line: 0.5,
        minute: 27,
        period: '1H',
        score_home: 0,
        score_away: 0,
        p_model: 0.64,
        verdict: 'ALERTA',
        confidence: 'MEDIA',
        conviction: 'ALTA',
        context_json: '{}',
        reason_codes: '',
        model_version: 'baseline-v0',
        data_quality: 'complete',
        created_at: createdAt,
        valid_until: future,
        status: 'open',
        settled_at: null,
        settlement_basis: null,
        profit_1u: null,
        sent_at: null,
        send_attempts: 0,
        send_error: null
    };
}

test('sweepPendingAlerts reintenta sent_at NULL y no aborta si deliverAlert lanza', async () => {
    const { dir, file } = tempDb();
    const conn = await db.openDb(file);
    const original = alerts.deliverAlert;
    const calls = [];
    try {
        await db.insertAlertIfAbsent(conn, alertRow('a-sweep-1', '2026-01-01T00:00:00.000Z'));
        await db.insertAlertIfAbsent(conn, alertRow('a-sweep-2', '2026-01-01T00:01:00.000Z'));

        alerts.deliverAlert = async (_conn, row) => {
            calls.push(row.alert_id);
            if (row.alert_id === 'a-sweep-1') throw new Error('boom');
            return { status: 'sent' };
        };

        const errors = [];
        await collector.sweepPendingAlerts(conn, Date.now() + 60000, errors);

        assert.deepEqual(calls, ['a-sweep-1', 'a-sweep-2']);
        assert.ok(errors.some(e => e.includes('a-sweep-1') && e.includes('boom')));
        assert.equal(errors.filter(e => e.includes('a-sweep-2')).length, 0);
    } finally {
        alerts.deliverAlert = original;
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
