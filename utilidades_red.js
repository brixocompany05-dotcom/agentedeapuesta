/**
 * UTILIDADES DE RED
 * Fetch con timeout y reintentos simples para no colgar el agente si un proveedor falla.
 */

const TIMEOUT_POR_DEFECTO = 15000; // 15 segundos
const REINTENTOS_POR_DEFECTO = 1;

async function fetchConTimeout(url, opciones = {}, timeoutMs = TIMEOUT_POR_DEFECTO, reintentos = REINTENTOS_POR_DEFECTO) {
    const intentos = Math.max(1, reintentos);
    let ultimoError = null;

    for (let i = 0; i < intentos; i++) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(url, { ...opciones, signal: controller.signal });
            clearTimeout(timeout);
            return res;
        } catch (e) {
            clearTimeout(timeout);
            ultimoError = e;
            if (i < intentos - 1) {
                await new Promise(r => setTimeout(r, 500 * (i + 1)));
            }
        }
    }

    throw ultimoError || new Error('Error de red');
}

module.exports = {
    fetchConTimeout,
    TIMEOUT_POR_DEFECTO
};
