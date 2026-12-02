'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const env = require('../src/db/env');

test('ENV_PATH points to the repository-root .env', () => {
    assert.equal(env.ENV_PATH, path.resolve(__dirname, '..', '.env'));
});

test('parseEnv ignora comentarios, acepta export y comillas', () => {
    const parsed = env.parseEnv([
        '# comentario',
        'LA_ENABLED=1',
        'export LA_DRY_RUN="0"',
        "LA_CHAT_ID='8704423570'",
        'LINEA_INVALIDA',
        'NO_ES_CLAVE=valor'
    ].join('\n'));
    assert.equal(parsed.LA_ENABLED, '1');
    assert.equal(parsed.LA_DRY_RUN, '0');
    assert.equal(parsed.LA_CHAT_ID, '8704423570');
    assert.equal(parsed.LINEA_INVALIDA, undefined);
});

test('loadEnv no pisa variables ya definidas en el entorno', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-env-'));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'LA_A=archivo\nLA_B=archivo\n', 'utf8');
    const target = { LA_A: 'sistema' };
    try {
        const res = env.loadEnv(file, target);
        assert.deepEqual(res.loaded, ['LA_B']);
        assert.equal(target.LA_A, 'sistema');
        assert.equal(target.LA_B, 'archivo');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('loadEnv no falla si .env no existe', () => {
    const res = env.loadEnv(path.join(os.tmpdir(), 'la-env-inexistente-12345'), {});
    assert.deepEqual(res.loaded, []);
    assert.deepEqual(res.values, {});
});
