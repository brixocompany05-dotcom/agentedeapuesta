'use strict';

const http = require('node:http');
const { handle: handleTick } = require('./live/tick_router');

function sendJson(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
}

function createServer({ tickHandler = handleTick } = {}) {
    return http.createServer((req, res) => {
        const pathname = String(req.url || '').split('?')[0];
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
        sendJson(res, 404, { ok: false, error: 'not_found' });
    });
}

module.exports = { createServer };
