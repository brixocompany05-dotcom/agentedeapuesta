const fs = require('fs');
let raw = fs.readFileSync('gemini_config.json', 'utf8').replace(/^\uFEFF/, '');
const config = JSON.parse(raw);

async function testThinking() {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${config.apiKey}`;
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: 'Calcula: si un equipo tiene probabilidad de 58% y la cuota es 1.90, ¿cuál es el porcentaje de Kelly fraccional al 25%? Muestra el resultado numérico exacto.' }] }]
            })
        });
        const data = await res.json();
        console.log("Respuesta de Gemini 3 Flash Preview:");
        console.log(data.candidates?.[0]?.content?.parts?.[0]?.text);
    } catch (e) {
        console.error("Error:", e.message);
    }
}
testThinking();