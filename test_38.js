const fs = require('fs');
let raw = fs.readFileSync('gemini_config.json', 'utf8').replace(/^\uFEFF/, '');
const config = JSON.parse(raw);

async function test38() {
    console.log("Probando gemini-3.8-flash...");
    const t0 = Date.now();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent?key=${config.apiKey}`;
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: 'Responde brevemente: ¿Estás activo y listo para el análisis deportivo?' }] }]
            })
        });
        const elapsed = Date.now() - t0;
        if (!res.ok) {
            const err = await res.text();
            console.log(`HTTP ${res.status}: ${err}`);
            return false;
        }
        const data = await res.json();
        console.log(`✅ [gemini-3.8-flash] OK en ${elapsed}ms:`, data.candidates?.[0]?.content?.parts?.[0]?.text?.trim());
        return true;
    } catch (e) {
        console.log("Error:", e.message);
        return false;
    }
}
test38();