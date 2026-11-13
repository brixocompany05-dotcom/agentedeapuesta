const key = process.env.NVIDIA_API_KEY || '';
if (!key) {
    console.error('Define la variable de entorno NVIDIA_API_KEY antes de ejecutar este test.');
    process.exit(1);
}
const prompt = `Eres el Agente Deportivo Personal del usuario.
Tu objetivo es responder de forma directa, certera y sin tecnicismos matemáticos.

CONSULTA: '¿Habrá gol en este partido?'
DATOS: Real Madrid vs Valencia (Minuto 67', Marcador 1-1). Ambos equipos atacando con intensidad, 8 remates a puerta en el segundo tiempo.
Decisión del sistema: Sí, alta probabilidad de al menos 1 gol más.

Responde al usuario en máximo 3 o 4 líneas explicando qué apostar, cuota aproximada y por qué con fútbol sencillo.`;

async function test() {
    const start = Date.now();
    try {
        const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + key,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: 'meta/muse-glimmer-30b',
                messages: [
                    { role: 'user', content: prompt }
                ],
                temperature: 0.1,
                max_tokens: 1024
            })
        });

        const d = await res.json();
        console.log('Duración (ms):', Date.now() - start);
        console.log('Finish reason:', d.choices?.[0]?.finish_reason);
        console.log('Reasoning:', d.choices?.[0]?.message?.reasoning_content);
        console.log('--- RESPUESTA FINAL (CONTENT) ---');
        console.log(d.choices?.[0]?.message?.content);
    } catch (e) {
        console.error('Error:', e);
    }
}

test();
