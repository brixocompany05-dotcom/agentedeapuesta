'use strict';

const path = require('node:path');
const { Resvg } = require('@resvg/resvg-js');
const ExcelJS = require('exceljs');
const { selectionName } = require('./formatter');

const FONT_PATH = path.join(__dirname, 'assets', 'DejaVuSans.ttf');
const HISTORY_TIME_ZONE = 'America/Lima';
const GROUPS = [
    { key: 'resultado', title: 'Ganadores y Doble Oportunidad', markets: ['1X2', 'DOUBLE_CHANCE'] },
    { key: 'goles', title: 'Goles (Más / Menos)', markets: ['OVER_UNDER'] },
    { key: 'sin_empate', title: 'Apuesta Sin Empate', markets: ['DNB'] },
    { key: 'ambos_anotan', title: 'Ambos Equipos Anotan', markets: ['BTTS'] }
];
const STATUS = {
    won: { label: 'GANADA', background: '#DCFCE7', color: '#166534' },
    lost: { label: 'PERDIDA', background: '#FEE2E2', color: '#991B1B' },
    void: { label: 'DEVUELTA', background: '#E2E8F0', color: '#334155' },
    open: { label: 'PENDIENTE', background: '#FEF3C7', color: '#92400E' }
};

function localDate(kickoff, timeZone = HISTORY_TIME_ZONE) {
    const date = new Date(kickoff);
    if (!kickoff || Number.isNaN(date.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-CA', {
        year: 'numeric', month: '2-digit', day: '2-digit', timeZone
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function historyTitle(selectedDate, timeZone) {
    if (selectedDate === 'all') return 'Historial prepartido · Todo';
    if (!selectedDate) return 'Historial de jugadas';
    const [year, month, day] = selectedDate.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day, 12));
    const label = new Intl.DateTimeFormat('es-PE', {
        weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', timeZone
    }).format(date).replace(/[,.]/g, '');
    return `Historial prepartido · ${label}`;
}

function escapeXml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function text(value, max = 100) {
    const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
    return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

function percent(value) {
    if (value === null || value === undefined || value === '') return '—';
    const number = Number(value);
    return Number.isFinite(number) ? `${(number * 100).toFixed(1)}%` : '—';
}

function formattedDate(kickoff, timeZone = HISTORY_TIME_ZONE) {
    const date = new Date(kickoff);
    if (!kickoff || Number.isNaN(date.getTime())) return 'Sin fecha';
    return new Intl.DateTimeFormat('es-PE', {
        day: '2-digit', month: '2-digit', year: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone
    }).format(date);
}

function marketSummaryForGroup(group, summaries = []) {
    const rows = summaries.filter(row => group.markets.includes(String(row.market || '').toUpperCase()));
    const won = rows.reduce((sum, row) => sum + (Number(row.won_count) || 0), 0);
    const decided = rows.reduce((sum, row) => sum + (Number(row.decided_count) || 0), 0);
    const voided = rows.reduce((sum, row) => sum + (Number(row.void_count) || 0), 0);
    const weighted = rows.reduce((sum, row) => {
        if (row.estimated_avg === null || row.estimated_avg === undefined || row.estimated_avg === '') return sum;
        const average = Number(row.estimated_avg);
        const count = Number(row.decided_count) || 0;
        return sum + (Number.isFinite(average) ? average * count : 0);
    }, 0);
    return {
        won,
        decided,
        voided,
        actual: decided ? won / decided : null,
        estimated: decided ? weighted / decided : null
    };
}

function prepareHistorySections(rows = [], summaries = [], { timeZone = HISTORY_TIME_ZONE, selectedDate } = {}) {
    const filteredRows = selectedDate && selectedDate !== 'all'
        ? (rows || []).filter(row => localDate(row.kickoff_at, timeZone) === selectedDate)
        : (rows || []);
    const sections = GROUPS.map(group => ({
        ...group,
        summary: marketSummaryForGroup(group, summaries),
        rows: filteredRows
            .filter(row => group.markets.includes(String(row.market || '').toUpperCase()))
            .map(row => {
                const home = String(row.home_team || 'Local');
                const away = String(row.away_team || 'Visita');
                const selection = selectionName({
                    market_key: String(row.market || '').toUpperCase(),
                    selection: row.selection,
                    line: row.line
                }, { home, away });
                const odds = Number(row.odds);
                const status = STATUS[String(row.status || '').toLowerCase()] || STATUS.void;
                return {
                    ...row,
                    dateLabel: formattedDate(row.kickoff_at, timeZone),
                    matchLabel: `${home} vs ${away}`,
                    selectionLabel: selection,
                    oddsLabel: Number.isFinite(odds) && odds > 1 ? odds.toFixed(2) : '—',
                    probabilityLabel: percent(row.probability),
                    statusLabel: status.label,
                    statusBackground: status.background,
                    statusColor: status.color
                };
            })
    }));
    return sections;
}

function svgText(x, y, value, { size = 18, fill = '#0F172A', weight = 400, anchor = 'start' } = {}) {
    return `<text x="${x}" y="${y}" font-family="DejaVu Sans" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${escapeXml(value)}</text>`;
}

function buildHistorySvg(sections, title = 'Historial de jugadas') {
    const visibleSections = sections.filter(section => section.rows.length);
    const width = 1600;
    const margin = 32;
    const cardWidth = width - margin * 2;
    const innerX = margin + 24;
    const innerWidth = cardWidth - 48;
    const summaryRows = sections.filter(section => section.summary.decided || section.summary.voided);
    const summaryHeight = summaryRows.length ? 45 + Math.ceil(summaryRows.length / 2) * 100 : 0;
    const summaryTop = 122;
    let currentY = summaryRows.length ? summaryTop + summaryHeight + 26 : summaryTop;
    const tableHeight = section => 48 + 48 + section.rows.length * 58 + 20;
    const height = currentY + visibleSections.reduce((sum, section) => sum + tableHeight(section) + 18, 0) + 34;
    const pieces = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
        '<rect width="100%" height="100%" fill="#F8FAFC"/>',
        svgText(margin, 56, title, { size: 32, weight: 700 }),
        svgText(margin, 88, 'Pronósticos prepartido recomendados · resultados confirmados y pendientes', { size: 17, fill: '#475569' })
    ];

    if (summaryRows.length) {
        const boxGap = 14;
        const boxWidth = (cardWidth - 2 * 24 - boxGap) / 2;
        pieces.push(svgText(margin + 24, summaryTop + 24, 'Resumen acumulado', { size: 19, weight: 700 }));
        summaryRows.forEach((section, index) => {
            const column = index % 2;
            const row = Math.floor(index / 2);
            const x = margin + 24 + column * (boxWidth + boxGap);
            const y = summaryTop + 38 + row * 100;
            const stats = section.summary;
            pieces.push(
                `<rect x="${x}" y="${y}" width="${boxWidth}" height="88" rx="12" fill="#FFFFFF" stroke="#E2E8F0"/>`,
                svgText(x + 18, y + 29, section.title, { size: 16, weight: 700 }),
                svgText(x + 18, y + 58, `${stats.won} de ${stats.decided} ganadas · Real ${percent(stats.actual)} · Bot ${percent(stats.estimated)}${stats.voided ? ` · ${stats.voided} devueltas` : ''}`, { size: 14, fill: '#334155' })
            );
        });
    }

    const widths = [140, 350, 520, 120, 120, 238];
    const headers = ['Fecha', 'Partido', 'Jugada', 'Cuota', 'Est. Bot', 'Estado'];
    visibleSections.forEach(section => {
        const cardY = currentY;
        pieces.push(
            `<rect x="${margin}" y="${cardY}" width="${cardWidth}" height="${tableHeight(section)}" rx="14" fill="#FFFFFF" stroke="#E2E8F0"/>`,
            svgText(innerX, cardY + 32, section.title, { size: 20, weight: 700 }),
            `<rect x="${innerX}" y="${cardY + 48}" width="${innerWidth}" height="48" rx="7" fill="#0F172A"/>`
        );
        let x = innerX;
        headers.forEach((header, index) => {
            pieces.push(svgText(x + 14, cardY + 78, header, { size: 14, fill: '#FFFFFF', weight: 700 }));
            x += widths[index];
        });
        section.rows.forEach((item, rowIndex) => {
            const rowY = cardY + 96 + rowIndex * 58;
            pieces.push(`<rect x="${innerX}" y="${rowY}" width="${innerWidth}" height="58" fill="${rowIndex % 2 ? '#F1F5F9' : '#FFFFFF'}"/>`);
            const values = [
                text(item.dateLabel, 24),
                text(item.matchLabel, 38),
                text(item.selectionLabel, 62),
                item.oddsLabel,
                item.probabilityLabel,
                item.statusLabel
            ];
            let columnX = innerX;
            values.forEach((value, columnIndex) => {
                if (columnIndex === 5) {
                    const pillWidth = 112;
                    const pillX = columnX + 14;
                    pieces.push(
                        `<rect x="${pillX}" y="${rowY + 15}" width="${pillWidth}" height="28" rx="14" fill="${item.statusBackground}"/>`,
                        svgText(pillX + pillWidth / 2, rowY + 34, value, { size: 12, fill: item.statusColor, weight: 700, anchor: 'middle' })
                    );
                } else {
                    pieces.push(svgText(columnX + 14, rowY + 35, value, {
                        size: 13,
                        fill: columnIndex === 4 ? '#334155' : '#0F172A',
                        weight: columnIndex === 2 ? 600 : 400
                    }));
                }
                columnX += widths[columnIndex];
            });
        });
        currentY += tableHeight(section) + 18;
    });
    if (!visibleSections.length) {
        pieces.push(svgText(margin + 24, currentY + 28, 'Todavía no hay jugadas prepartido para mostrar.', { size: 17, fill: '#475569' }));
    }
    pieces.push('</svg>');
    return pieces.join('');
}

async function renderHistoryPngBuffer({ rows = [], summaries = [], timeZone, selectedDate } = {}) {
    const sections = prepareHistorySections(rows, summaries, { timeZone, selectedDate });
    const svg = buildHistorySvg(sections, historyTitle(selectedDate, timeZone));
    const renderer = new Resvg(svg, {
        font: { fontFiles: [FONT_PATH], loadSystemFonts: false }
    });
    return Buffer.from(renderer.render().asPng());
}

function applyHeaderStyle(row) {
    row.eachCell(cell => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.alignment = { vertical: 'middle', wrapText: true };
    });
    row.height = 24;
}

async function renderHistoryXlsxBuffer({ rows = [], summaries = [], timeZone, selectedDate } = {}) {
    const sections = prepareHistorySections(rows, summaries, { timeZone, selectedDate });
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Agente Deportivo';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Historial', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
        { key: 'date', width: 21 }, { key: 'match', width: 34 }, { key: 'pick', width: 45 },
        { key: 'odds', width: 12 }, { key: 'probability', width: 14 }, { key: 'status', width: 15 }
    ];
    sheet.mergeCells('A1:F1');
    sheet.getCell('A1').value = historyTitle(selectedDate, timeZone);
    sheet.getCell('A1').font = { bold: true, size: 16, color: { argb: 'FF0F172A' } };
    sheet.getCell('A1').alignment = { vertical: 'middle' };
    sheet.getRow(1).height = 30;

    sheet.addRow([]);
    sheet.mergeCells('A3:F3');
    sheet.getCell('A3').value = 'Resumen acumulado por mercado';
    sheet.getCell('A3').font = { bold: true, size: 12 };
    const summaryHeader = sheet.addRow(['Mercado', 'Ganadas', 'Decididas', 'Acierto real', 'Estimación bot', 'Devueltas']);
    applyHeaderStyle(summaryHeader);
    for (const section of sections.filter(item => item.summary.decided || item.summary.voided)) {
        const stats = section.summary;
        const row = sheet.addRow([
            section.title, stats.won, stats.decided,
            stats.actual, stats.estimated, stats.voided
        ]);
        row.getCell(4).numFmt = '0.0%';
        row.getCell(5).numFmt = '0.0%';
        row.eachCell(cell => { cell.alignment = { vertical: 'middle', wrapText: true }; });
    }

    for (const section of sections.filter(item => item.rows.length)) {
        sheet.addRow([]);
        const titleRow = sheet.addRow([section.title]);
        sheet.mergeCells(titleRow.number, 1, titleRow.number, 6);
        titleRow.getCell(1).font = { bold: true, size: 12, color: { argb: 'FF0F172A' } };
        const header = sheet.addRow(['Fecha', 'Partido', 'Jugada', 'Cuota', 'Est. Bot', 'Estado']);
        applyHeaderStyle(header);
        section.rows.forEach((item, index) => {
            const row = sheet.addRow([
                item.dateLabel, item.matchLabel, item.selectionLabel,
                item.oddsLabel === '—' ? null : Number(item.oddsLabel),
                item.probability !== null && item.probability !== undefined && Number.isFinite(Number(item.probability))
                    ? Number(item.probability) : null,
                item.statusLabel
            ]);
            row.getCell(4).numFmt = '0.00';
            row.getCell(5).numFmt = '0.0%';
            row.eachCell(cell => { cell.alignment = { vertical: 'middle', wrapText: true }; });
            if (index % 2) {
                row.eachCell(cell => {
                    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
                });
            }
            const status = STATUS[String(item.status || '').toLowerCase()] || STATUS.void;
            row.getCell(6).fill = {
                type: 'pattern', pattern: 'solid',
                fgColor: { argb: `FF${status.background.slice(1)}` }
            };
            row.getCell(6).font = { bold: true, color: { argb: `FF${status.color.slice(1)}` } };
            row.height = 28;
        });
    }
    sheet.columns.forEach((column, columnIndex) => {
        const maxLength = sheet.getColumn(columnIndex + 1).values.reduce((max, value) => {
            const cellValue = value && typeof value === 'object' && 'richText' in value
                ? value.richText.map(part => part.text).join('')
                : String(value ?? '');
            return Math.max(max, cellValue.length);
        }, 10);
        column.width = Math.min(54, Math.max(13, maxLength + 2));
    });
    const output = await workbook.xlsx.writeBuffer();
    return Buffer.from(output);
}

module.exports = {
    GROUPS,
    buildHistorySvg,
    prepareHistorySections,
    renderHistoryPngBuffer,
    renderHistoryXlsxBuffer
};
