const assert = require('node:assert/strict');
const { comitesAnteriores, personaEstuvoEnComite, personaPerteneceAComite } = require('../src/utils/comitesRegistro');
const { crearCartaRenuncia } = require('../src/utils/cartaRenuncia');

const persona = { id: 'prueba', comite_id: 'gr3R', observaciones: '[30-11-2026] Cambio de comité/programa: COMITE DE VIVIENDA RURAL LA FUERZA -> COMITÉ DE VIVIENDA RURAL KÜME RUKA. Motivo: traslado. Usuario: prueba' };
const fuerza = { id: 'comite_1', nombre: 'COMITÉ DE VIVIENDA RURAL LA FUERZA' };
const esfuerzo = { id: 'comite_5', nombre: 'COMITÉ DE VIVIENDA RURAL EL ESFUERZO' };
assert.deepEqual(comitesAnteriores(persona.observaciones), ['COMITE DE VIVIENDA RURAL LA FUERZA']);
assert.equal(personaEstuvoEnComite(persona, fuerza), true);
assert.equal(personaEstuvoEnComite(persona, esfuerzo), false);
assert.equal(personaPerteneceAComite(persona, fuerza, []), false);
assert.deepEqual(comitesAnteriores(''), []);
assert.equal(personaPerteneceAComite({ id: 'prueba', comite_id: 'gr2R' }, fuerza, []), true);
const html = crearCartaRenuncia({ nombre: 'Prueba', rut: '1', direccion: 'Prueba', comite: 'La Fuerza', fecha: 'Hoy', causal: 'Motivo <prueba>' }, { logoMunicipal: '', logoVivienda: '' });
assert.match(html, /Motivo de la renuncia: Motivo &lt;prueba&gt;/);
console.log('Pruebas de historial y carta aprobadas.');
