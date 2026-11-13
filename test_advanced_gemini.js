const fs = require('fs');
let raw = fs.readFileSync('gemini_config.json', 'utf8').replace(/^\uFEFF/, '');
const config = JSON.parse(raw);

const modelsToTest = [
    'gemini-3.7-flash',
    'gemini-3.8-flash',
    'gemini-3-flash-preview',
    'gemini-3.5-flash',
    'gemini-pro-latest'
];

async function testOne(m) {
    const t0 = Date.now();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${config.apiKey}`;
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: 'En 1 oracion: explica la regla matematica de valor esperado en apuestas.' }] }]
            })
        });
        const elapsed = Date.now() - t0;
        if (!res.ok) {
            const err = await res.text();
            console.log(`❌ [${m}] HTTP ${res.status}: ${err.slice(0, 100)}`);
            return false;
        }
        const data = await res.json();
        const txt = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim()?.slice(0, 150);
        console.log(`✅ [${m}] OK en ${elapsed}ms: ${txt}`);
        return true;
    } catch (e) {
        console.log(`❌ [${m}] Error: ${e.message}`);
        return false;
    }
}

async function run() {
    for (const m of modelsToTest) {
        await testOne(m);
    }
}
run();