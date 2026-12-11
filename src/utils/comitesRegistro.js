const COMITES_FIJOS = [
  { codigo: "gr1R", idRegistro: "comite_0", nombre: "Comité de Vivienda Rural Mi Nuevo Hogar", tipo: "RURAL" },
  { codigo: "gr2R", idRegistro: "comite_1", nombre: "Comité de Vivienda Rural La Fuerza", tipo: "RURAL" },
  { codigo: "gr3R", idRegistro: "comite_2", nombre: "Comité de Vivienda Rural Küme Ruka", tipo: "RURAL" },
  { codigo: "gr4R", idRegistro: "comite_3", nombre: "Comité de Vivienda Rural Newen Mapu", tipo: "RURAL" },
  { codigo: "gr5R", idRegistro: "comite_4", nombre: "Comité de Vivienda Rural Kimey Ruca", tipo: "RURAL" },
  { codigo: "gr6R", idRegistro: "comite_5", nombre: "Comité de Vivienda Rural El Esfuerzo", tipo: "RURAL" },
  { codigo: "gr1U", idRegistro: "comite_6", nombre: "Comité de Vivienda Urbano Pioneros de Lautaro", tipo: "URBANO" },
  { codigo: "gr2U", idRegistro: "comite_7", nombre: "Comité de Vivienda Urbano (Por Constituir)", tipo: "URBANO" },
];

const COMITES_HABITABILIDAD = [
  { id: "comite_desmarque", codigo: "comite_desmarque", nombre: "DESMARQUE DE VIVIENDA", tipo: "DESMARQUE", programaId: "habitabilidad" },
];

const comitesBase = [...COMITES_FIJOS, ...COMITES_HABITABILIDAD];
const normComiteComparar = (valor) => String(valor || "").toLowerCase().trim()
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ");

const buscarComiteBase = (comite = {}) => {
  const refs = [comite.id, comite.codigo].filter(Boolean);
  const nombre = normComiteComparar(comite.nombre);
  return comitesBase.find(base => refs.includes(base.codigo) || refs.includes(base.idRegistro)) ||
    comitesBase.find(base => nombre && normComiteComparar(base.nombre) === nombre) ||
    (nombre === normComiteComparar("Comité de Vivienda Rural (Por Constituir)")
      ? COMITES_FIJOS.find(base => base.codigo === "gr6R")
      : undefined);
};

const referenciasComite = (comite = {}) => {
  const base = buscarComiteBase(comite);
  return [comite.id, comite.codigo, base?.codigo, base?.idRegistro].filter(Boolean).map(String);
};

// Los traslados se guardan como líneas cronológicas en las observaciones.
const comitesAnteriores = (observaciones = "") => String(observaciones).split("\n")
  .map(linea => linea.match(/Cambio de comité\/programa:\s*(.*?)\s*->\s*(.*?)\. Motivo:/i))
  .filter(Boolean)
  .map(coincidencia => coincidencia[1].trim())
  .filter(nombre => nombre && normComiteComparar(nombre) !== normComiteComparar("SIN COMITE / QUITAR DE COMITE"));

const personaEstuvoEnComite = (persona = {}, comite = {}) => {
  const nombre = normComiteComparar(comite.nombre);
  const base = buscarComiteBase(comite);
  return comitesAnteriores(persona.observaciones).some(anterior =>
    normComiteComparar(anterior) === nombre ||
    (base && buscarComiteBase({ nombre: anterior }) === base));
};

const personaPerteneceAComite = (persona = {}, comite = {}, solicitudes = []) => {
  const refs = referenciasComite(comite);
  const nombreComite = normComiteComparar(comite.nombre);
  const coincideComite = (id, nombre) => refs.includes(String(id || "")) ||
    Boolean(nombreComite && nombreComite === normComiteComparar(nombre));
  const comiteActual = persona.comiteId || persona.comite_id;
  // La asignación actual tiene prioridad sobre las solicitudes históricas.
  if (comiteActual || normComiteComparar(persona.comite)) {
    return coincideComite(comiteActual, persona.comite);
  }
  const ultimoTraslado = String(persona.observaciones || "").split("\n")
    .filter(linea => linea.includes("Cambio de comité/programa:")).pop();
  if (ultimoTraslado?.includes(" -> SIN COMITE / QUITAR DE COMITE. Motivo:")) return false;

  const esDesmarque = refs.includes("comite_desmarque") ||
    (comite.programaId || comite.programa_id) === "habitabilidad" ||
    nombreComite === normComiteComparar(COMITES_HABITABILIDAD[0].nombre);
  return solicitudes.some(solicitud =>
    (solicitud.personaId || solicitud.persona_id) === persona.id &&
    ((esDesmarque && (solicitud.programaId || solicitud.programa_id) === "habitabilidad") ||
      coincideComite(solicitud.codigoComite || solicitud.codigo_comite, solicitud.comite))
  );
};

module.exports = { COMITES_FIJOS, COMITES_HABITABILIDAD, buscarComiteBase, normComiteComparar, personaPerteneceAComite, comitesAnteriores, personaEstuvoEnComite };
