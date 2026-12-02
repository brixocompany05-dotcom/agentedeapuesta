'use strict';

const http = require('node:http');
const { handle: handleTick, tokenMatches } = require('./live/tick_router');
const predictionService = require('./engine/service');

function sendJson(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

function createServer({ tickHandler = handleTick, predictor = predictionService } = {}) {
    return http.createServer((req, res) => {
        const url = new URL(String(req.url || '/'), 'http://localhost');
        const pathname = url.pathname;
        if (req.method === 'GET' && (pathname === '/health' || pathname === '/ping')) {
            sendJson(res, 200, {
                ok: true,
                service: 'agente-deportivo-vivo',
                commit: process.env.RENDER_GIT_COMMIT || null
            });
            return;
        }
        if (req.method === 'POST' && pathname === '/internal/live-analyst/tick') {
            tickHandler(req, res);
            return;
        }
        const matchRoute = pathname.match(/^\/internal\/predict\/match\/([^/]+)$/);
        const todayRoute = pathname === '/internal/predict/today';
        if (req.method === 'GET' && (matchRoute || todayRoute)) {
            if (!tokenMatches(process.env.LA_TICK_TOKEN, req.headers['x-la-token'])) {
                sendJson(res, 401, { ok: false, error: 'unauthorized' });
                return;
            }
            void (async () => {
                try {
                    if (matchRoute) {
                        const matchId = decodeURIComponent(matchRoute[1]);
                        const result = await predictor.analyzeMatch({
                            matchId,
                            leagueSlug: url.searchParams.get('league') || undefined
                        });
                        sendJson(res, 200, result);
                    } else {
                        const result = await predictor.analyzeTodayMatches({
                            date: url.searchParams.get('date') || undefined
                        });
                        sendJson(res, 200, result);
                    }
                } catch (error) {
                    console.error('prediction_endpoint_failed', error);
                    if (!res.headersSent) sendJson(res, 502, { ok: false, error: 'prediction_failed' });
                }
            })();
            return;
        }
        sendJson(res, 404, { ok: false, error: 'not_found' });
    });
}

module.exports = { createServer };
