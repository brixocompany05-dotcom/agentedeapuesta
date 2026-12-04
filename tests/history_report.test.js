'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const {
    GROUPS,
    MAX_VISIBLE_ROWS,
    prepareHistorySections,
    buildHistorySvg,
    renderHistoryPngBuffer,
    renderHistoryXlsxBuffer
} = require('../src/telegram/history_report');

const rows = [
    { id: 'r1', kickoff_at: '2026-12-02T23:00:00Z', home_team: 'Arsenal', away_team: 'Chelsea', market: '1X2', selection: 'HOME', odds: 1.8, probability: 0.72, status: 'won' },
    { id: 'r2', kickoff_at: '2026-12-02T22:00:00Z', home_team: 'Celta', away_team: 'Getafe', market: 'OVER_UNDER', selection: 'OVER', line: 2.5, odds: null, probability: 0.65, status: 'lost' },
    { id: 'r3', kickoff_at: '2026-12-02T21:00:00Z', home_team: 'Almería', away_team: 'Eibar', market: 'DNB', selection: 'HOME', odds: 2.05, probability: 0.51, status: 'void' },
    { id: 'r4', kickoff_at: '2026-12-02T20:00:00Z', home_team: 'Inter', away_team: 'Milan', market: 'BTTS', selection: 'YES', odds: 1.7, probability: 0.68, status: 'won' }
];
const summaries = [
    { market: '1X2', won_count: 2, decided_count: 3, void_count: 1, estimated_avg: 0.72 },
    { market: 'DOUBLE_CHANCE', won_count: 2, decided_count: 4, void_count: 0, estimated_avg: 0.75 },
    { market: 'OVER_UNDER', won_count: 1, decided_count: 2, void_count: 0, estimated_avg: 0.65 },
    { market: 'DNB', won_count: 0, decided_count: 1, void_count: 2, estimated_avg: 0.51 },
    { market: 'BTTS', won_count: 3, decided_count: 5, void_count: 0, estimated_avg: 0.68 }
];

test('historial PNG is valid and report sections stay split into the four market tables', async () => {
    const sections = prepareHistorySections(rows, summaries, { timeZone: 'America/Lima' });
    assert.deepEqual(sections.map(section => section.title), GROUPS.map(group => group.title));
    assert.deepEqual(sections.map(section => section.rows.length), [1, 1, 1, 1]);
    assert.equal(sections[0].summary.decided, 7);
    assert.ok(sections[0].summary.estimated > 0.73 && sections[0].summary.estimated < 0.74);
    assert.equal(sections[1].rows[0].selectionLabel, 'Más de 2.5 goles');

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
