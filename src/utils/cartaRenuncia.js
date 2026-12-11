const escaparHtml = (valor) => String(valor ?? "").replace(/[&<>"']/g, caracter => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[caracter]);

function crearCartaRenuncia(datos, { logoMunicipal, logoVivienda }) {
  const { nombre, rut, direccion, comuna, comite, fecha, causal } = Object.fromEntries(
    Object.entries(datos).map(([campo, valor]) => [campo, escaparHtml(valor)])
  );
  const domicilio = comuna ? `${direccion}, comuna de ${comuna}` : direccion;
  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Carta de renuncia</title>
  <style>
    @page { size: letter; margin: 2.5cm 3cm; }
    * { box-sizing: border-box; }
    body { margin: 0; background: white; color: black; font: 12pt/1.5 Arial, sans-serif; }
    main { max-width: 21.59cm; margin: auto; padding: 1.4rem clamp(1rem, 6vw, 3cm); overflow-wrap: anywhere; }
    header { display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
    header img { width: auto; height: 55px; max-width: 45%; object-fit: contain; }
    h1 { margin: 1.25em 0; text-align: center; font-size: 14pt; }
    p { margin: 0 0 1.1em; }
    .cierre { break-inside: avoid; margin-top: 2.4em; }
    .firma { text-align: center; margin: 3em auto 0; max-width: 31em; }
    .firma-linea { width: 75%; border-top: 1px solid black; margin: 0 auto .5em; }
    @media print { main { padding: 0; max-width: none; } }
  </style>
</head>
<body>
  <main>
    <header>
      <img src="${escaparHtml(logoMunicipal)}" alt="Ilustre Municipalidad de Lautaro">
      <img src="${escaparHtml(logoVivienda)}" alt="Unidad de Vivienda de Lautaro">
    </header>
    <h1>CARTA DE RENUNCIA</h1>
    <p>Yo, <strong>${nombre}</strong>, RUT <strong>${rut}</strong>, con domicilio en ${domicilio}, presento mi renuncia como integrante del comité <strong>${comite}</strong>, en el marco del programa <strong>D.S. 49, Construcción en Sitio Propio</strong>, gestionado por la Entidad Patrocinante <strong>Ilustre Municipalidad de Lautaro</strong>.</p>
    ${causal ? `<p>Motivo de la renuncia: ${causal}</p>` : '<p>La renuncia se presenta por motivos personales.</p>'}
    <p>Agradezco de antemano la oportunidad de haber participado.</p>
    <section class="cierre" aria-label="Fecha y firma">
      <p>Lautaro, ${fecha}.</p>
      <div class="firma">
        <div class="firma-linea"></div>
        <strong>${nombre}</strong><br>RUT ${rut}<br>Firma del solicitante
      </div>
    </section>
  </main>
</body>
</html>`;
}

const CARPETA_CARTAS_RENUNCIA = "RenunciasSERVIU/";
const esCarpetaCartaRenuncia = (carpeta) => String(carpeta || "").startsWith(CARPETA_CARTAS_RENUNCIA);

module.exports = { crearCartaRenuncia, CARPETA_CARTAS_RENUNCIA, esCarpetaCartaRenuncia };
