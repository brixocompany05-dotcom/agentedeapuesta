'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { Resvg } = require('@resvg/resvg-js');
const ExcelJS = require('exceljs');
const { selectionName } = require('./formatter');
const { selectOfficialPrematchPick } = require('../engine/service');

const FONT_CANDIDATES = [
    path.resolve(__dirname, 'assets', 'DejaVuSans.ttf'),
    path.resolve(process.cwd(), 'src', 'telegram', 'assets', 'DejaVuSans.ttf'),
    path.resolve(process.cwd(), 'assets', 'DejaVuSans.ttf')
];
const FONT_PATH = FONT_CANDIDATES.find(candidate => fs.existsSync(candidate));
const MAX_VISIBLE_ROWS = 25;
const HISTORY_TIME_ZONE = 'America/Lima';
const GROUPS = [
    { key: 'ganador', title: 'Ganador del partido (1X2)', markets: ['1X2'] },
    { key: 'doble_oportunidad', title: 'Doble Oportunidad', markets: ['DOUBLE_CHANCE'] },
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

function historyPickScore(row) {
    const odds = Number(row?.market_odds ?? row?.odds);
    const prob = Number(row?.probability);
    if (!Number.isFinite(odds) || !Number.isFinite(prob)) return -Infinity;
    return (odds * prob - 1) * 100 * prob;
}

/**
 * Oficiales del historial: máximo 1 por partido. Respeta `is_primary = 1`
 * persistido (si hay varios, el de mayor edgePct * prob y luego prob); para
 * filas históricas sin marcar aplica la misma regla EV+ de
 * `selectOfficialPrematchPick` (cuota 1.35–2.80, EV >= 2%). Los partidos sin
 * jugada con valor real quedan fuera. Ordena kickoff_at DESC, id DESC.
 * @param {unknown} rows
 * @returns {Record<string, unknown>[]}
 */
function selectPrimaryHistoryRows(rows = []) {
    const groups = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || typeof row !== 'object') continue;
        const key = row.match_id !== null && row.match_id !== undefined && String(row.match_id) !== ''
            ? String(row.match_id)
            : `${row.home_team}|${row.away_team}|${row.kickoff_at}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }
    const selected = [];
    for (const groupRows of groups.values()) {
        const primaries = groupRows.filter(row => Number(row.is_primary) === 1);
        if (primaries.length) {
            let best = primaries[0];
            for (const row of primaries.slice(1)) {
                const score = historyPickScore(row);
                const bestScore = historyPickScore(best);
                const prob = Number(row.probability);
                const bestProb = Number(best.probability);
                if (score > bestScore
                    || (score === bestScore && Number.isFinite(prob) && Number.isFinite(bestProb) && prob > bestProb)) {
                    best = row;
                }
            }
            selected.push(best);
            continue;
        }
        const pick = selectOfficialPrematchPick(groupRows);
        if (pick) selected.push(pick);
    }
    selected.sort((left, right) => {
        const leftTime = Date.parse(left.kickoff_at);
        const rightTime = Date.parse(right.kickoff_at);
        const timeDiff = (Number.isFinite(rightTime) ? rightTime : -Infinity)
            - (Number.isFinite(leftTime) ? leftTime : -Infinity);
        if (timeDiff) return timeDiff;
        const leftId = String(left.id ?? '');
        const rightId = String(right.id ?? '');
        if (leftId === rightId) return 0;
        return leftId < rightId ? 1 : -1;
    });
    return selected;
}

/**
 * Resumen por mercado SOLO desde filas oficiales recibidas
 * (won/lost/void): [{ market, won_count, decided_count, void_count,
 * estimated_avg }]. `estimated_avg` promedia probability en decididas.
 * @param {unknown} rows
 * @returns {Array<Record<string, unknown>>}
 */
function summarizeHistoryRowsByMarket(rows = []) {
    const byMarket = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || typeof row !== 'object') continue;
        const status = String(row.status || '').toLowerCase();
        if (!['won', 'lost', 'void'].includes(status)) continue;
        const market = String(row.market || '').toUpperCase();
        if (!market) continue;
        if (!byMarket.has(market)) {
            byMarket.set(market, {
                market,
                won_count: 0,
                decided_count: 0,
                void_count: 0,
                estimated_sum: 0,
                estimated_count: 0
            });
        }
        const entry = byMarket.get(market);
        if (status === 'won') entry.won_count += 1;
        if (status === 'void') entry.void_count += 1;
        if (status === 'won' || status === 'lost') {
            entry.decided_count += 1;
            const prob = Number(row.probability);
            if (Number.isFinite(prob)) {
                entry.estimated_sum += prob;
                entry.estimated_count += 1;
            }
        }
    }
    return [...byMarket.values()].map(({ estimated_sum, estimated_count, ...rest }) => ({
        ...rest,
        estimated_avg: estimated_count > 0 ? estimated_sum / estimated_count : null
    }));
}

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
        .replace(/'/g, '&#39;');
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
    const filteredRows = selectedDate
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
    const totalRows = sections.reduce((total, section) => total + section.rows.length, 0);
    const visibleRows = new Set(sections.flatMap(section => section.rows)
        .sort((left, right) => Date.parse(right.kickoff_at) - Date.parse(left.kickoff_at))
        .slice(0, MAX_VISIBLE_ROWS));
    const visibleSections = sections.map(section => ({
        ...section,
        rows: section.rows.filter(row => visibleRows.has(row))
    })).filter(section => section.rows.length);
    const hasHiddenRows = totalRows > MAX_VISIBLE_ROWS;
    const width = 860;
    const margin = 12;
    const cardWidth = width - margin * 2;
    const innerX = margin + 8;
    const innerWidth = cardWidth - 16;
    const summaryRows = sections.filter(section => section.summary.decided || section.summary.voided);
    const summaryHeight = summaryRows.length ? 36 + Math.ceil(summaryRows.length / 2) * 72 : 0;
    const summaryTop = 90;
    let currentY = summaryRows.length ? summaryTop + summaryHeight + 14 : summaryTop;
    const tableHeight = section => 38 + 34 + section.rows.length * 48 + 14;
    const height = currentY + visibleSections.reduce((sum, section) => sum + tableHeight(section) + 12, 0)
        + (visibleSections.length ? 20 : 42) + (hasHiddenRows ? 30 : 0);
    const pieces = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
        '<rect width="100%" height="100%" fill="#F8FAFC"/>',
        svgText(margin, 30, title, { size: 22, weight: 700 }),
        svgText(margin, 52, 'Predicciones oficiales EV+ (1 por partido · cuotas 1.35–2.80)', { size: 12, fill: '#475569' })
    ];

    if (summaryRows.length) {
        const boxGap = 8;
        const boxWidth = (cardWidth - 2 * 8 - boxGap) / 2;
        pieces.push(svgText(margin + 8, summaryTop + 14, 'Resumen del día', { size: 14, weight: 700 }));
        summaryRows.forEach((section, index) => {
            const column = index % 2;
            const row = Math.floor(index / 2);
            const x = margin + 8 + column * (boxWidth + boxGap);
            const y = summaryTop + 20 + row * 72;
            const stats = section.summary;
            pieces.push(
                `<rect x="${x}" y="${y}" width="${boxWidth}" height="64" rx="8" fill="#FFFFFF" stroke="#E2E8F0"/>`,
                svgText(x + 12, y + 22, section.title, { size: 12, weight: 700 }),
                svgText(x + 12, y + 45, `${stats.won}/${stats.decided} ganadas · Real ${percent(stats.actual)} · Bot ${percent(stats.estimated)}${stats.voided ? ` · ${stats.voided} devueltas` : ''}`, { size: 11, fill: '#334155' })
            );
        });
    }

    const widths = [126, 174, 228, 68, 89, 135];
    const headers = ['Fecha', 'Partido', 'Jugada', 'Cuota', 'Est. Bot', 'Estado'];
    visibleSections.forEach(section => {
        const cardY = currentY;
        pieces.push(
            `<rect x="${margin}" y="${cardY}" width="${cardWidth}" height="${tableHeight(section)}" rx="14" fill="#FFFFFF" stroke="#E2E8F0"/>`,
            svgText(innerX, cardY + 24, section.title, { size: 16, weight: 700 }),
            `<rect x="${innerX}" y="${cardY + 34}" width="${innerWidth}" height="34" rx="6" fill="#0F172A"/>`
        );
        let x = innerX;
        headers.forEach((header, index) => {
            pieces.push(svgText(x + 8, cardY + 57, header, { size: 18, fill: '#FFFFFF', weight: 700 }));
            x += widths[index];
        });
        section.rows.forEach((item, rowIndex) => {
            const rowY = cardY + 68 + rowIndex * 48;
            pieces.push(`<rect x="${innerX}" y="${rowY}" width="${innerWidth}" height="48" fill="${rowIndex % 2 ? '#F1F5F9' : '#FFFFFF'}"/>`);
            const values = [
                text(item.dateLabel, 20),
                text(item.matchLabel, 18),
                text(item.selectionLabel, 26),
                item.oddsLabel,
                item.probabilityLabel,
                item.statusLabel
            ];
            let columnX = innerX;
            values.forEach((value, columnIndex) => {
                if (columnIndex === 5) {
                    const pillWidth = 118;
                    const pillX = columnX + 8;
                    pieces.push(
                        `<rect x="${pillX}" y="${rowY + 10}" width="${pillWidth}" height="28" rx="14" fill="${item.statusBackground}"/>`,
                        svgText(pillX + pillWidth / 2, rowY + 29, value, { size: 14, fill: item.statusColor, weight: 700, anchor: 'middle' })
                    );
                } else {
                    pieces.push(svgText(columnX + 8, rowY + 30, value, {
                        size: columnIndex === 0 ? 13 : 16,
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
        pieces.push(svgText(margin + 24, currentY + 28, 'No hubo jugadas oficiales con cuota de valor (+2% EV) en esta fecha.', { size: 17, fill: '#475569' }));
    }
    if (hasHiddenRows) {
        pieces.push(svgText(margin, currentY + 6, 'Mostrando ' + MAX_VISIBLE_ROWS + ' de ' + totalRows + ' jugadas · Descargá el Excel para ver todas', {
            size: 13, fill: '#475569'
        }));
    }
    pieces.push('</svg>');
    return pieces.join('');
}

async function renderHistoryPngBuffer({ rows = [], summaries = [], timeZone, selectedDate } = {}) {
    if (!FONT_PATH) throw new Error('No se encontró DejaVuSans.ttf en: ' + FONT_CANDIDATES.join(', '));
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

async function renderHistoryXlsxBuffer({ rows = [], summaries = [], timeZone, selectedDate, allDates = false } = {}) {
    const sections = prepareHistorySections(rows, summaries, {
        timeZone,
        selectedDate: allDates ? undefined : selectedDate
    });
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Agente Deportivo';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Historial', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
        { key: 'date', width: 21 }, { key: 'match', width: 34 }, { key: 'pick', width: 45 },
        { key: 'odds', width: 12 }, { key: 'probability', width: 14 }, { key: 'status', width: 15 }
    ];
    sheet.mergeCells('A1:F1');
    sheet.getCell('A1').value = allDates
        ? 'Historial oficial completo (EV+ · 1 por partido)'
        : historyTitle(selectedDate, timeZone);
    sheet.getCell('A1').font = { bold: true, size: 16, color: { argb: 'FF0F172A' } };
    sheet.getCell('A1').alignment = { vertical: 'middle' };
    sheet.getRow(1).height = 30;

    sheet.addRow([]);
    sheet.mergeCells('A3:F3');
    sheet.getCell('A3').value = allDates ? 'Resumen oficial por mercado' : 'Resumen del día por mercado';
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
    MAX_VISIBLE_ROWS,
    buildHistorySvg,
    prepareHistorySections,
    renderHistoryPngBuffer,
    renderHistoryXlsxBuffer,
    selectOfficialPrematchPick,
    selectPrimaryHistoryRows,
    summarizeHistoryRowsByMarket
};
