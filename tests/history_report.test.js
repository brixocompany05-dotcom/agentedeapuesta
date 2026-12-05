'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ExcelJS = require('exceljs');
const db = require('../src/db/db');
const service = require('../src/engine/service');
const {
    GROUPS,
    MAX_VISIBLE_ROWS,
    prepareHistorySections,
    buildHistorySvg,
    renderHistoryPngBuffer,
    renderHistoryXlsxBuffer,
    selectOfficialPrematchPick,
    selectPrimaryHistoryRows,
    summarizeHistoryRowsByMarket
} = require('../src/telegram/history_report');

const rows = [
    { id: 'r1', kickoff_at: '2026-12-02T23:00:00Z', home_team: 'Arsenal', away_team: 'Chelsea', market: '1X2', selection: 'HOME', odds: 1.8, probability: 0.72, status: 'won' },
    { id: 'r2', kickoff_at: '2026-12-02T22:00:00Z', home_team: 'Celta', away_team: 'Getafe', market: 'OVER_UNDER', selection: 'OVER', line: 2.5, odds: null, probability: 0.65, status: 'lost' },
    { id: 'r3', kickoff_at: '2026-12-02T21:00:00Z', home_team: 'Almería', away_team: 'Eibar', market: 'DNB', selection: 'HOME', odds: 2.05, probability: 0.51, status: 'void' },
    { id: 'r4', kickoff_at: '2026-12-02T20:00:00Z', home_team: 'Inter', away_team: 'Milan', market: 'BTTS', selection: 'YES', odds: 1.7, probability: 0.68, status: 'won' },
    { id: 'r5', kickoff_at: '2026-12-02T19:00:00Z', home_team: 'Sevilla', away_team: 'Betis', market: 'DOUBLE_CHANCE', selection: '1X', odds: 1.35, probability: 0.82, status: 'won' }
];
const summaries = [
    { market: '1X2', won_count: 2, decided_count: 3, void_count: 1, estimated_avg: 0.72 },
    { market: 'DOUBLE_CHANCE', won_count: 2, decided_count: 4, void_count: 0, estimated_avg: 0.75 },
    { market: 'OVER_UNDER', won_count: 1, decided_count: 2, void_count: 0, estimated_avg: 0.65 },
    { market: 'DNB', won_count: 0, decided_count: 1, void_count: 2, estimated_avg: 0.51 },
    { market: 'BTTS', won_count: 3, decided_count: 5, void_count: 0, estimated_avg: 0.68 }
];

test('historial PNG is valid and report sections stay split into the five market tables', async () => {
    const sections = prepareHistorySections(rows, summaries, { timeZone: 'America/Lima' });
    assert.deepEqual(sections.map(section => section.title), GROUPS.map(group => group.title));
    assert.deepEqual(sections.map(section => section.rows.length), [1, 1, 1, 1, 1]);
    // 1X2 y DOUBLE_CHANCE ya no se mezclan: 3 decididas en Ganador, 4 en Doble.
    assert.equal(sections[0].summary.decided, 3);
    assert.equal(sections[1].summary.decided, 4);
    assert.ok(sections[0].summary.estimated > 0.71 && sections[0].summary.estimated < 0.73);
    assert.equal(sections[2].rows[0].selectionLabel, 'Más de 2.5 goles');

    const png = await renderHistoryPngBuffer({ rows, summaries, timeZone: 'America/Lima' });
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(png.length > 1024);
});

test('PNG escapes dynamic text and limits large reports while XLSX keeps every row', async () => {
    const escapedTeam = 'A&B < > " \' >';
    const manyRows = Array.from({ length: 30 }, (_, index) => ({
        id: 'large-' + index,
        kickoff_at: '2026-12-03T08:00:00Z',
        home_team: index === 0 ? escapedTeam : 'Equipo ' + index,
        away_team: 'Visitante ' + index,
        market: '1X2',
        selection: 'HOME',
        odds: 1.8,
        probability: 0.7,
        status: 'open'
    }));
    const sections = prepareHistorySections(manyRows, [], {
        timeZone: 'America/Lima', selectedDate: '2026-12-03'
    });
    const svg = buildHistorySvg(sections, 'Historial "especial" & <día>');
    assert.equal(MAX_VISIBLE_ROWS, 25);
    assert.match(svg, /Mostrando 25 de 30 jugadas · Descargá el Excel para ver todas/);
    assert.match(svg, /A&amp;B &lt; &gt; &quot; &#39; &gt;/);
    assert.doesNotMatch(svg, /A&B < >/);
    assert.ok(!svg.includes('Equipo 29 vs Visitante 29'));

    const png = await renderHistoryPngBuffer({
        rows: manyRows, timeZone: 'America/Lima', selectedDate: '2026-12-03'
    });
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

    const xlsx = await renderHistoryXlsxBuffer({
        rows: manyRows, timeZone: 'America/Lima', selectedDate: '2026-12-03'
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(xlsx);
    const sheet = workbook.getWorksheet('Historial');
    const matchNames = [];
    sheet.eachRow(row => {
        if (String(row.getCell(2).value || '').startsWith('Equipo ')
            || String(row.getCell(2).value || '').startsWith('A&B ')) matchNames.push(row.getCell(2).value);
    });
    assert.equal(matchNames.length, 30);
});

test('historial XLSX is readable and contains separate market blocks and status fills', async () => {
    const xlsx = await renderHistoryXlsxBuffer({ rows, summaries, timeZone: 'America/Lima' });
    assert.equal(xlsx.subarray(0, 2).toString(), 'PK');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(xlsx);
    const sheet = workbook.getWorksheet('Historial');
    assert.ok(sheet);
    const values = [];
    sheet.eachRow(row => row.eachCell(cell => values.push(cell.value)));
    for (const title of GROUPS.map(group => group.title)) assert.ok(values.includes(title));
    assert.ok(values.includes('Jugada'));
    assert.ok(values.includes('Resumen del día por mercado'));
    const wonRow = sheet.getRows(1, sheet.rowCount).find(row => row.getCell(6).value === 'GANADA');
    assert.equal(wonRow.getCell(6).fill.fgColor.argb, 'FFDCFCE7');
    assert.equal(wonRow.getCell(6).font.color.argb, 'FF166534');
});

test('PNG y Excel filtran por fecha Lima e incluyen el estado PENDIENTE sin alterar el acierto real', async () => {
    const dailyRows = [
        { id: 'pending', kickoff_at: '2026-12-03T08:00:00Z', home_team: 'Pendiente FC', away_team: 'Visita', market: '1X2', selection: 'HOME', odds: 1.8, probability: 0.7, status: 'open' },
        { id: 'won', kickoff_at: '2026-12-03T09:00:00Z', home_team: 'Ganador FC', away_team: 'Rival', market: '1X2', selection: 'HOME', odds: 1.6, probability: 0.75, status: 'won' },
        { id: 'other-day', kickoff_at: '2026-12-04T08:00:00Z', home_team: 'Otro Día FC', away_team: 'Rival', market: '1X2', selection: 'HOME', odds: 1.9, probability: 0.6, status: 'lost' }
    ];
    const summary = [{ market: '1X2', won_count: 1, decided_count: 1, void_count: 0, estimated_avg: 0.75 }];
    const sections = prepareHistorySections(dailyRows, summary, {
        timeZone: 'America/Lima', selectedDate: '2026-12-03'
    });
    assert.deepEqual(sections[0].rows.map(row => row.id), ['pending', 'won']);
    assert.equal(sections[0].rows[0].statusLabel, 'PENDIENTE');
    assert.equal(sections[0].rows[0].statusBackground, '#FEF3C7');
    assert.equal(sections[0].summary.actual, 1);
    const svg = buildHistorySvg(sections, 'Historial prepartido · jue 03/12/2026');
    assert.match(svg, /width="860"/);
    assert.match(svg, /font-size="16"/);
    assert.match(svg, /font-size="18"/);
    assert.match(svg, /Historial prepartido · jue 03\/12\/2026/);
    assert.match(svg, /PENDIENTE/);
    assert.doesNotMatch(svg, /Otro Día FC/);

    const png = await renderHistoryPngBuffer({
        rows: dailyRows, summaries: summary, timeZone: 'America/Lima', selectedDate: '2026-12-03'
    });
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

    const xlsx = await renderHistoryXlsxBuffer({
        rows: dailyRows, summaries: summary, timeZone: 'America/Lima', selectedDate: '2026-12-03'
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(xlsx);
    const sheet = workbook.getWorksheet('Historial');
    const visibleValues = [];
    sheet.eachRow(row => row.eachCell(cell => visibleValues.push(cell.value)));
    assert.ok(visibleValues.includes('PENDIENTE'));
    assert.ok(visibleValues.includes('Historial prepartido · jue 03/12/2026'));
    assert.ok(visibleValues.includes('Pendiente FC vs Visita'));
    assert.ok(!visibleValues.includes('Otro Día FC vs Rival'));
    const pendingRow = sheet.getRows(1, sheet.rowCount).find(row => row.getCell(6).value === 'PENDIENTE');
    assert.equal(pendingRow.getCell(6).fill.fgColor.argb, 'FFFEF3C7');
    assert.equal(pendingRow.getCell(6).font.color.argb, 'FF92400E');
});

test('selectOfficialPrematchPick: EV+ en [1.35, 2.80], ALTA > MEDIA y luego edgePct * prob', () => {
    assert.equal(selectOfficialPrematchPick, service.selectOfficialPrematchPick);
    const pick = overrides => ({
        market_key: '1X2', selection: 'HOME', conviction: 'ALTA', ...overrides
    });

    // EV negativo: 1.57 × 0.558 = 0.876 → -12.4% → no oficial.
    assert.equal(selectOfficialPrematchPick([pick({ odds: 1.57, probability: 0.558 })]), null);
    assert.equal(selectOfficialPrematchPick([pick({ market_odds: 1.57, probability: 0.558 })]), null);
    // Cuotas fuera de [1.35, 2.80] aunque el EV aritmético sea positivo.
    assert.equal(selectOfficialPrematchPick([pick({ odds: 1.18, probability: 0.95 })]), null);
    assert.equal(selectOfficialPrematchPick([pick({ odds: 3.50, probability: 0.50 })]), null);
    // Convicción fuera de ALTA/MEDIA o datos faltantes: no oficial.
    assert.equal(selectOfficialPrematchPick([pick({ odds: 2.0, probability: 0.9, conviction: 'DESCARTAR' })]), null);
    assert.equal(selectOfficialPrematchPick([pick({ probability: 0.9 })]), null);
    assert.equal(selectOfficialPrematchPick([]), null);

    // 1.91 × 0.544 = 1.039 → +3.9% EV → oficial (misma referencia).
    const oficial = pick({ odds: 1.91, probability: 0.544 });
    assert.equal(selectOfficialPrematchPick([oficial]), oficial);
    const oficialPorMarketOdds = pick({ market_odds: 1.91, probability: 0.544 });
    assert.equal(selectOfficialPrematchPick([oficialPorMarketOdds]), oficialPorMarketOdds);

    // ALTA débil en puntaje le gana a MEDIA con mucho mayor edgePct * prob.
    const altaDebil = pick({ odds: 1.91, probability: 0.544, conviction: 'ALTA' });
    const mediaFuerte = pick({ odds: 2.0, probability: 0.7, conviction: 'MEDIA', selection: 'AWAY' });
    assert.equal(selectOfficialPrematchPick([mediaFuerte, altaDebil]), altaDebil);

    // Misma convicción: gana el mayor edgePct * prob (20% × 0.6 = 12 > 3.9% × 0.544).
    const altaFuerte = pick({ odds: 2.0, probability: 0.6, conviction: 'ALTA', selection: 'DRAW' });
    assert.equal(selectOfficialPrematchPick([altaDebil, altaFuerte]), altaFuerte);
});

test('selectPrimaryHistoryRows: 1 oficial por partido, respeta is_primary y excluye sin valor', () => {
    const base = { home_team: 'Local', away_team: 'Visita', status: 'won' };
    const rows = [
        // m1: ALTA con poco puntaje le gana a la MEDIA con gran EV (misma regla).
        { ...base, id: 'm1-ev-negativo', match_id: 'm1', kickoff_at: '2026-12-02T20:00:00Z', market: '1X2', selection: 'HOME', odds: 1.57, probability: 0.558, conviction: 'ALTA' },
        { ...base, id: 'm1-media', match_id: 'm1', kickoff_at: '2026-12-02T20:00:00Z', market: 'BTTS', selection: 'YES', odds: 2.0, probability: 0.7, conviction: 'MEDIA' },
        { ...base, id: 'm1-alta', match_id: 'm1', kickoff_at: '2026-12-02T20:00:00Z', market: '1X2', selection: 'HOME', odds: 1.91, probability: 0.544, conviction: 'ALTA' },
        // m2: sin valor real (cuotas fuera de rango) → queda fuera del historial.
        { ...base, id: 'm2-cuota-baja', match_id: 'm2', kickoff_at: '2026-12-02T22:00:00Z', market: '1X2', selection: 'HOME', odds: 1.18, probability: 0.95, conviction: 'ALTA' },
        { ...base, id: 'm2-cuota-alta', match_id: 'm2', kickoff_at: '2026-12-02T22:00:00Z', market: 'DOUBLE_CHANCE', selection: '1X', odds: 3.5, probability: 0.5, conviction: 'MEDIA' },
        // m3: is_primary = 1 persistido manda aunque otra fila tenga mejor puntaje.
        { ...base, id: 'm3-primaria', match_id: 'm3', kickoff_at: '2026-12-03T01:00:00Z', market: 'DNB', selection: 'HOME', odds: 1.5, probability: 0.6, conviction: 'MEDIA', is_primary: 1 },
        { ...base, id: 'm3-resto', match_id: 'm3', kickoff_at: '2026-12-03T01:00:00Z', market: '1X2', selection: 'HOME', odds: 2.2, probability: 0.7, conviction: 'ALTA', is_primary: 0 },
        // Legacy sin match_id: agrupa por equipos + kickoff.
        { ...base, id: 'legacy-1', kickoff_at: '2026-12-01T20:00:00Z', market: '1X2', selection: 'HOME', odds: 1.8, probability: 0.7, conviction: 'ALTA' },
        { ...base, id: 'legacy-2', kickoff_at: '2026-12-01T20:00:00Z', market: 'BTTS', selection: 'YES', odds: 1.57, probability: 0.558, conviction: 'ALTA' }
    ];
    const selected = selectPrimaryHistoryRows(rows);
    // kickoff_at DESC: m3 (03/12) > m1 (02/12) > legacy (01/12); m2 excluido.
    assert.deepEqual(selected.map(row => row.id), ['m3-primaria', 'm1-alta', 'legacy-1']);

    // Con varias is_primary = 1 gana la de mayor edgePct * prob y luego prob.
    const multi = selectPrimaryHistoryRows([
        { ...base, id: 'multi-debil', match_id: 'm9', kickoff_at: '2026-12-02T20:00:00Z', market: '1X2', selection: 'HOME', odds: 1.91, probability: 0.544, conviction: 'ALTA', is_primary: 1 },
        { ...base, id: 'multi-fuerte', match_id: 'm9', kickoff_at: '2026-12-02T20:00:00Z', market: '1X2', selection: 'AWAY', odds: 2.0, probability: 0.6, conviction: 'ALTA', is_primary: 1 }
    ]);
    assert.deepEqual(multi.map(row => row.id), ['multi-fuerte']);
});

test('summarizeHistoryRowsByMarket: solo won/lost/void de las filas recibidas', () => {
    const summaries = summarizeHistoryRowsByMarket([
        { market: '1X2', status: 'won', probability: 0.544 },
        { market: '1X2', status: 'lost', probability: 0.6 },
        { market: '1X2', status: 'void', probability: 0.9 },
        { market: '1x2', status: 'open', probability: 0.99 },
        { market: 'BTTS', status: 'void', probability: 0.7 },
        { market: 'BTTS', status: 'void', probability: 0.8 },
        { market: 'DNB', status: 'open', probability: 0.7 }
    ]);
    assert.equal(summaries.length, 2);
    const ganador = summaries.find(row => row.market === '1X2');
    assert.equal(ganador.won_count, 1);
    assert.equal(ganador.decided_count, 2);
    assert.equal(ganador.void_count, 1);
    assert.ok(Math.abs(ganador.estimated_avg - 0.572) < 1e-9);
    const btts = summaries.find(row => row.market === 'BTTS');
    assert.deepEqual(
        { won: btts.won_count, decided: btts.decided_count, voided: btts.void_count, avg: btts.estimated_avg },
        { won: 0, decided: 0, voided: 2, avg: null }
    );
});

test('renderHistoryXlsxBuffer con allDates: una sola hoja Historial con varios días', async () => {
    const multiDayRows = [
        { id: 'dia1', match_id: 'md1', kickoff_at: '2026-12-02T23:00:00Z', home_team: 'Arsenal', away_team: 'Chelsea', market: '1X2', selection: 'HOME', odds: 1.91, probability: 0.544, status: 'won', conviction: 'ALTA' },
        { id: 'dia2', match_id: 'md2', kickoff_at: '2026-12-04T23:00:00Z', home_team: 'Inter', away_team: 'Milan', market: 'BTTS', selection: 'YES', odds: 1.85, probability: 0.62, status: 'lost', conviction: 'ALTA' }
    ];
    const xlsx = await renderHistoryXlsxBuffer({
        rows: multiDayRows,
        summaries: summarizeHistoryRowsByMarket(selectPrimaryHistoryRows(multiDayRows)),
        timeZone: 'America/Lima',
        selectedDate: '2026-12-02',
        allDates: true
    });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(xlsx);
    assert.equal(workbook.worksheets.length, 1);
    const sheet = workbook.getWorksheet('Historial');
    assert.ok(sheet);
    assert.equal(sheet.getCell('A1').value, 'Historial oficial completo (EV+ · 1 por partido)');
    assert.equal(sheet.getCell('A3').value, 'Resumen oficial por mercado');
    const values = [];
    sheet.eachRow(row => row.eachCell(cell => values.push(cell.value)));
    assert.ok(values.includes('Arsenal vs Chelsea'));
    assert.ok(values.includes('Inter vs Milan'));
});

test('SVG: subtítulo oficial, Fecha sin encimar y mensaje cuando no hay oficiales', () => {
    const emptySections = prepareHistorySections([], [], {
        timeZone: 'America/Lima', selectedDate: '2026-12-03'
    });
    const emptySvg = buildHistorySvg(emptySections, 'Historial prepartido');
    assert.match(emptySvg, /Predicciones oficiales EV\+ \(1 por partido · cuotas 1\.35–2\.80\)/);
    assert.match(emptySvg, /No hubo jugadas oficiales con cuota de valor \(\+2% EV\) en esta fecha\./);
    assert.match(emptySvg, /width="860"/);

    const longSections = prepareHistorySections([{
        id: 'long', kickoff_at: '2026-12-03T08:00:00Z',
        home_team: 'Un Equipo Local Extremadamente Largo FC',
        away_team: 'Visitante Con Nombre Muy Largo United',
        market: '1X2', selection: 'HOME', odds: 1.9, probability: 0.6, status: 'won'
    }], [], { timeZone: 'America/Lima', selectedDate: '2026-12-03' });
    const svg = buildHistorySvg(longSections, 'Historial prepartido');
    assert.match(svg, /font-size="13"/);
    assert.doesNotMatch(svg, /Un Equipo Local Extremadamente Largo FC/);
});

test('migración agrega is_primary a prematch_predictions sin perder filas', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-is-primary-mig-'));
    const file = path.join(dir, 'legacy.sqlite');
    const raw = new DatabaseSync(file);
    try {
        raw.exec(`
            CREATE TABLE prematch_predictions (
                id TEXT PRIMARY KEY, match_id TEXT NOT NULL, league_slug TEXT NOT NULL,
                home_team TEXT NOT NULL, away_team TEXT NOT NULL, kickoff_at TEXT NOT NULL,
                market TEXT NOT NULL, selection TEXT NOT NULL, model_version TEXT NOT NULL,
                created_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open'
            );
        `);
        raw.prepare(`INSERT INTO prematch_predictions
            (id, match_id, league_slug, home_team, away_team, kickoff_at, market, selection, model_version, created_at)
            VALUES ('old-1', 'old-match', 'eng.1', 'Home FC', 'Away FC', '2026-01-01T09:00:00.000Z', '1X2', 'HOME', 'multimarket-v1', '2026-01-01T00:00:00.000Z')`).run();
    } finally {
        raw.close();
    }

    const conn = await db.openDb(file);
    try {
        const cols = (await db.query(conn, 'PRAGMA table_info(prematch_predictions)')).rows.map(row => row.name);
        assert.ok(cols.includes('is_primary'));
        const rowsBefore = (await db.query(conn,
            'SELECT id, is_primary FROM prematch_predictions WHERE id = ?', ['old-1'])).rows;
        assert.equal(rowsBefore.length, 1);
        assert.equal(Number(rowsBefore[0].is_primary), 0);
        await db.query(conn, 'UPDATE prematch_predictions SET is_primary = 1 WHERE id = ?', ['old-1']);
        const rowsAfter = (await db.query(conn,
            'SELECT is_primary FROM prematch_predictions WHERE id = ?', ['old-1'])).rows;
        assert.equal(Number(rowsAfter[0].is_primary), 1);
    } finally {
        await conn.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
