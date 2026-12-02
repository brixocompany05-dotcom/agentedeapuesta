'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function listJavaScriptFiles(dir, files = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) listJavaScriptFiles(fullPath, files);
        else if (entry.isFile() && entry.name.endsWith('.js')) files.push(fullPath);
    }
    return files;
}

const files = [
    path.join(ROOT, 'index.js'),
    ...listJavaScriptFiles(path.join(ROOT, 'src')),
    ...listJavaScriptFiles(path.join(ROOT, 'tests'))
];
const errors = [];

for (const file of files) {
    try {
        execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    } catch (error) {
        errors.push({
            file: path.relative(ROOT, file),
            error: String(error.stderr || error.message || error).split('\n').slice(0, 6).join('\n')
        });
    }
}

if (errors.length) {
    console.error(JSON.stringify({ ok: false, checked: files.length, errors }, null, 2));
    process.exit(1);
}
console.log(JSON.stringify({ ok: true, checked: files.length }, null, 2));
