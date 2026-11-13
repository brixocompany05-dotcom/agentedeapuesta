'use strict';

/**
 * MIGRACIÓN Y SINCRONIZACIÓN MANUAL A FIREBASE
 * ============================================
 * Sube toda la base SQLite (`base_datos_quant.sqlite`) y los archivos de
 * aprendizaje/estado (`conocimiento_vivo.json`, `ratings.json`, etc.) hacia
 * Cloud Firestore en el proyecto `agentedeapuesta`.
 *
 * Uso:
 *   node ia/subir_firebase.js
 *   npm run firebase:subir
 */

const FB = require('./firebase_sync');

async function main() {
    console.log('Conectando con Cloud Firestore (proyecto agentedeapuesta)...');
    const st = FB.estadoFirebase();
    if (!st.inicializado) {
        console.error('Error inicializando Firebase Admin SDK:', st.motivo);
        process.exit(1);
    }
    console.log(`Credencial cargada: ${st.rutaCredencial} (projectId=${st.projectId})`);

    const res = await FB.subirTodoAFirebase({ onLog: m => console.log(m) });
    if (!res.ok) {
        console.error('Fallo en la subida:', res.motivo);
        process.exit(1);
    }

    const remoto = await FB.verificarEstadoRemoto();
    console.log('\nConteo verificado en Cloud Firestore:');
    if (remoto.ok) {
        for (const [col, n] of Object.entries(remoto.conteos)) {
            console.log(`  - ${col}: ${n} documentos`);
        }
    }
    console.log(`\nSincronización completada. Total subidos en esta corrida: ${res.totalDocumentosSubidos}`);
    process.exit(0);
}

main().catch(err => {
    console.error('Error inesperado:', err);
    process.exit(1);
});
