/** `node ia/estado.js` — estado real del sistema (sin marketing). */
const I = require('./integracion');
console.log(JSON.stringify(I.estado(), null, 2));
