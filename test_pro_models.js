const fs = require('fs');
const config = JSON.parse(fs.readFileSync('gemini_config.json', 'utf8'));

async function testModel(m) {
    const t0 = Date.now();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${config.apiKey}`;
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: 'Calcula brevemente en 1 frase: si un equipo tiene xG 1.8 contra xG 0.6 y cuota 1.95, ¿tiene valor esperado positivo?' }] }]
            })
        });
        const elapsed = Date.now() - t0;
        if (!res.ok) {
            console.log(`[${m}] ERROR HTTP ${res.status}`);
            return;
        }
        const data = await res.json();
        console.log(`[${m}] OK en ${elapsed}ms:`, data.candidates?.[0]?.content?.parts?.[0]?.text?.trim()?.slice(0, 150));
    } catch (e) {
        console.log(`[${m}] FALLO:`, e.message);
    }
}

async function run() {
    await testModel('gemini-3-flash-preview');
    await testModel('gemini-3.1-pro-preview');
}
run();
