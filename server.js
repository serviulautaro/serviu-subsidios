const express = require('express');
require('dotenv').config();
const multer = require('multer');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { execFileSync } = require('child_process');
const { createClient } = require('@supabase/supabase-js');
const { Pool } = require('pg');
const { S3Client, HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, GetObjectCommand, CopyObjectCommand } = require('@aws-sdk/client-s3');
const JSZip = require('jszip');
const { personaPerteneceAComite, personaEstuvoEnComite, comitesAnteriores } = require('./src/utils/comitesRegistro');
const { crearCartaRenuncia, CARPETA_CARTAS_RENUNCIA, esCarpetaCartaRenuncia } = require('./src/utils/cartaRenuncia');
const { LOGO_MUNI, LOGO_VIVIENDA } = require('./src/utils/logosInstitucionales');
// (documentos generados en HTML — sin dependencia docx)

const app = express();
app.use(cors());
app.use(express.json({ limit: '100mb' }));
// Servir archivos estáticos bajo /files/ (separado de la API /archivos/)
app.use('/files', express.static(path.join(__dirname, 'documentos')));

// Crear carpeta documentos si no existe
const docsDir = path.join(__dirname, 'documentos');
if (!fs.existsSync(docsDir)) fs.mkdirSync(docsDir);

// Inicializar base de datos
const db = new Database(path.join(__dirname, 'serviu.db'));

const SUPABASE_URL = 'https://qirjfgjesjzikouehmib.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFpcmpmZ2plc2p6aWtvdWVobWliIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzc2NjgxMTUsImV4cCI6MjA5MzI0NDExNX0.7bDpXPZyc-Ovt-EWBqCl3RsbPqiU_eSAa98F_ufbVqU';
const supabaseServer = createClient(SUPABASE_URL, SUPABASE_KEY);
const pgPool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
      max: Number(process.env.PGPOOL_MAX || 10),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
    })
  : null;
if (pgPool) {
  pgPool.on('error', (err) => {
    console.error('[pg] Error de conexion en reposo:', err.message);
  });
}
let cacheBootstrap = null;
let cacheSolicitudes = null;
const SOLICITUDES_SELECT_BASE = 'id,persona_id,persona_nombre,programa_id,fecha,comite,codigo_comite,tipo_comite,profesional_comite,fecha_visita,calificacion_desmarque,respuesta_serviu_estado';
const SOLICITUDES_SELECT_LISTADO = `${SOLICITUDES_SELECT_BASE},documentos`;
const TABLAS_PERMITIDAS = new Set(['comites', 'personas', 'solicitudes', 'programas_custom', 'archivos_solicitante', 'visitas', 'revisiones_abogado', 'audit_log', 'app_users']);
const ADMIN_KEY = process.env.ADMIN_KEY || Buffer.from('MTk2NTYw', 'base64').toString('utf8');
let r2ClientCache = null;
let r2ClientCacheKey = '';

const r2Config = () => ({
  enabled: String(process.env.R2_ENABLED || '').toLowerCase() === 'true',
  bucket: String(process.env.R2_BUCKET_NAME || '').trim(),
  endpoint: String(process.env.R2_ENDPOINT || '').trim(),
  accessKeyId: String(process.env.R2_ACCESS_KEY_ID || '').trim(),
  secretAccessKey: String(process.env.R2_SECRET_ACCESS_KEY || '').trim(),
});

const r2Disponible = () => {
  const cfg = r2Config();
  return cfg.enabled && cfg.bucket && cfg.endpoint && cfg.accessKeyId && cfg.secretAccessKey;
};

const r2Client = () => {
  const cfg = r2Config();
  if (!r2Disponible()) {
    const err = new Error('Cloudflare R2 no esta configurado en Environment Variables.');
    err.status = 503;
    throw err;
  }
  const cacheKey = [cfg.endpoint, cfg.accessKeyId, cfg.bucket].join('|');
  if (!r2ClientCache || r2ClientCacheKey !== cacheKey) {
    r2ClientCache = new S3Client({
      region: 'auto',
      endpoint: cfg.endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
    r2ClientCacheKey = cacheKey;
  }
  return r2ClientCache;
};

const limpiarR2Prefix = (value = '') => String(value || '')
  .replace(/\\/g, '/')
  .split('/')
  .map(p => p.trim())
  .filter(p => p && p !== '.' && p !== '..')
  .join('/');

const r2ObjectKey = (carpeta = '', nombre = '') => {
  const prefix = limpiarR2Prefix(carpeta);
  const file = path.basename(String(nombre || '').replace(/\\/g, '/')).trim();
  if (!file) {
    const err = new Error('Nombre de archivo invalido para R2.');
    err.status = 400;
    throw err;
  }
  return prefix ? `${prefix}/${file}` : file;
};

const streamToBuffer = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

const r2FolderSegment = (value = '', fallback = 'sin_dato') => {
  const clean = String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  return clean || fallback;
};

const r2MimeFromName = (nombre = '') => {
  const ext = path.extname(String(nombre || '')).toLowerCase();
  return ({
    '.pdf': 'application/pdf',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.zip': 'application/zip',
  })[ext] || 'application/octet-stream';
};

const obtenerBufferR2 = async (key, bucketOverride = '') => {
  const cfg = r2Config();
  const bucket = bucketOverride || cfg.bucket;
  const out = await r2Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return {
    buffer: await streamToBuffer(out.Body),
    mimeType: out.ContentType || 'application/octet-stream',
  };
};

const nombreContentDisposition = (nombre = 'documento') => {
  const seguro = String(nombre || 'documento')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\\r\n]/g, '_');
  return `inline; filename="${seguro}"; filename*=UTF-8''${encodeURIComponent(nombre || 'documento')}`;
};

// Entrega documentos R2 como stream. Esto evita cargar archivos grandes completos
// en la memoria de Render y permite que los visores PDF soliciten solo los rangos
// que necesitan. HEAD consulta únicamente los metadatos del objeto.
const servirObjetoR2 = async (req, res, { bucket, key, nombre = '' }) => {
  const range = String(req.headers.range || '').trim();
  const params = { Bucket: bucket, Key: key };
  const out = req.method === 'HEAD'
    ? await r2Client().send(new HeadObjectCommand(params))
    : await r2Client().send(new GetObjectCommand({ ...params, ...(range ? { Range: range } : {}) }));

  res.status(range && out.ContentRange ? 206 : 200);
  res.setHeader('Content-Type', out.ContentType || r2MimeFromName(nombre || key));
  res.setHeader('Content-Disposition', nombreContentDisposition(nombre || path.posix.basename(key)));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Serviu-Documento-Fuente', 'Cloudflare R2');
  if (out.ContentLength != null) res.setHeader('Content-Length', String(out.ContentLength));
  if (out.ContentRange) res.setHeader('Content-Range', out.ContentRange);
  if (out.ETag) res.setHeader('ETag', out.ETag);
  if (out.LastModified) res.setHeader('Last-Modified', out.LastModified.toUTCString());
  if (req.method === 'HEAD') return res.end();

  await new Promise((resolve, reject) => {
    out.Body.once('error', reject);
    res.once('finish', resolve);
    res.once('close', resolve);
    out.Body.pipe(res);
  });
};

const timeout = (promise, ms, message) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))
]);

const quoteIdent = (name) => '"' + String(name).replace(/"/g, '""') + '"';
const requirePg = () => {
  if (!pgPool) {
    const err = new Error('DATABASE_URL no configurada en el servidor.');
    err.status = 503;
    throw err;
  }
  return pgPool;
};
const validarTabla = (table) => {
  if (!TABLAS_PERMITIDAS.has(table)) {
    const err = new Error('Tabla no permitida.');
    err.status = 400;
    throw err;
  }
};
const validarAdmin = (key) => {
  if (String(key || '') !== ADMIN_KEY) {
    const err = new Error('Clave de administrador incorrecta.');
    err.status = 403;
    throw err;
  }
};
const excluirCartasRenuncia = ` AND NOT starts_with(COALESCE(carpeta, ''), '${CARPETA_CARTAS_RENUNCIA}')`;
function validarCarpetaDocumentoNormal(archivos) {
  if (archivos.some(archivo => esCarpetaCartaRenuncia(archivo?.carpeta))) {
    const error = new Error('Use la sección Carta de renuncia para registrar este documento.');
    error.status = 403;
    throw error;
  }
}
// Migración: leer archivos físicos del repo git y guardarlos en PostgreSQL
async function migrarArchivosGitAPG() {
  if (!pgPool) return;
  try {
    const recorrer = (dir, base = '') => {
      let r = [];
      try {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
          const rel = base ? base + '/' + item.name : item.name;
          if (item.isDirectory()) r = r.concat(recorrer(path.join(dir, item.name), rel));
          else if (item.isFile() && !item.name.startsWith('.')) r.push({ ruta: path.join(dir, item.name), rel });
        }
      } catch {}
      return r;
    };

    const archivos = recorrer(docsDir);
    console.log('[migrar-git] Archivos en disco:', archivos.length);
    const mimeMap = { '.pdf':'application/pdf','.html':'text/html','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png' };
    let ok = 0, skip = 0;

    for (const { ruta, rel } of archivos) {
      try {
        const lastSlash = rel.lastIndexOf('/');
        if (lastSlash === -1) continue;
        const carpeta = rel.substring(0, lastSlash);
        const nombre = rel.substring(lastSlash + 1);
        const mime = mimeMap[path.extname(nombre).toLowerCase()] || 'application/octet-stream';

        // Buscar registro existente en PG por carpeta+nombre
        const { rows: existing } = await requirePg().query(
          `SELECT id, persona_id, data_url FROM archivos_solicitante WHERE carpeta=$1 AND nombre=$2 LIMIT 1`,
          [carpeta, nombre]
        );

        // Si ya tiene data_url, saltar
        if (existing.length && existing[0].data_url) { skip++; continue; }

        const buf = fs.readFileSync(ruta);
        const dataUrl = 'data:' + mime + ';base64,' + buf.toString('base64');

        if (existing.length) {
          // Actualizar con data_url
          await requirePg().query(
            `UPDATE archivos_solicitante SET data_url=$1, mime_type=$2 WHERE id=$3`,
            [dataUrl, mime, existing[0].id]
          );
          ok++;
        } else {
          // Buscar persona_id — primero por carpeta exacta, luego por RUT
          const partes = carpeta.split('/');
          const rutCarpeta = partes[partes.length - 1];
          let personaId = null;

          // Intentar match por RUT en carpeta
          for (const parte of partes.reverse()) {
            const { rows } = await requirePg().query(
              `SELECT id FROM personas WHERE rut=$1 OR rut ILIKE $1 LIMIT 1`, [parte]
            );
            if (rows.length) { personaId = rows[0].id; break; }
          }

          if (personaId) {
            await requirePg().query(
              `INSERT INTO archivos_solicitante (id, persona_id, nombre, carpeta, data_url, mime_type)
               VALUES ($1,$2,$3,$4,$5,$6)
               ON CONFLICT(id) DO UPDATE SET data_url=EXCLUDED.data_url, mime_type=EXCLUDED.mime_type`,
              [archivoRegistroId(personaId, carpeta, nombre), personaId, nombre, carpeta, dataUrl, mime]
            );
            ok++;
          }
        }
      } catch(e) { /* skip */ }
    }
    console.log('[migrar-git] ' + ok + ' guardados, ' + skip + ' ya tenían data_url');
  } catch(e) { console.warn('[migrar-git] Error:', e.message); }
}

// Migración automática: copiar archivos de Supabase Storage → PostgreSQL
async function migrarArchivosSuapabaseAPG() {
  if (!pgPool) return;
  try {
    const { rows } = await requirePg().query(
      `SELECT id, persona_id, nombre, carpeta FROM archivos_solicitante
       WHERE data_url IS NULL AND nombre IS NOT NULL LIMIT 300`
    );
    if (!rows.length) { console.log('[migrar] Sin archivos pendientes.'); return; }
    console.log('[migrar] Archivos a migrar:', rows.length);
    const jwtKey = process.env.SUPABASE_JWT_SERVICE_ROLE;
    const https = require('https');
    const listarCarpeta = (prefix) => new Promise((resolve) => {
      const opts = {
        hostname: 'qirjfgjesjzikouehmib.supabase.co',
        path: '/storage/v1/object/list/documentos-solicitantes',
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + jwtKey, 'Content-Type': 'application/json' }
      };
      const req = https.request(opts, r => {
        let d = '';
        r.on('data', c => d += c);
        r.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve([]); } });
      });
      req.on('error', () => resolve([]));
      req.write(JSON.stringify({ prefix, limit: 1000, offset: 0 }));
      req.end();
    });
    const indice = {};
    const procesarCarpeta = async (prefix) => {
      const items = await listarCarpeta(prefix);
      for (const item of items) {
        if (item.id) {
          indice[item.name] = 'https://qirjfgjesjzikouehmib.supabase.co/storage/v1/object/authenticated/documentos-solicitantes/' + (prefix ? prefix.split('/').map(s=>encodeURIComponent(s)).join('/') + '/' : '') + encodeURIComponent(item.name);
        } else {
          await procesarCarpeta(prefix ? prefix + '/' + item.name : item.name);
        }
      }
    };
    await procesarCarpeta('');
    console.log('[migrar] Archivos indexados:', Object.keys(indice).length);
    let ok = 0, fail = 0;
    for (const row of rows) {
      try {
        const url = indice[row.nombre];
        if (!url) { fail++; continue; }
        const r = await fetch(url, { headers: { 'Authorization': 'Bearer ' + jwtKey }, signal: AbortSignal.timeout(15000) });
        if (!r.ok) { fail++; continue; }
        const ct = r.headers.get('content-type') || 'application/octet-stream';
        if (ct.includes('text/html') || ct.includes('application/json')) { fail++; continue; }
        const buf = Buffer.from(await r.arrayBuffer());
        if (!buf.length) { fail++; continue; }
        const dataUrl = 'data:' + ct + ';base64,' + buf.toString('base64');
        await requirePg().query(
          `UPDATE archivos_solicitante SET data_url=$1, mime_type=$2 WHERE id=$3`,
          [dataUrl, ct, row.id]
        );
        ok++;
      } catch(e) { fail++; }
    }
    console.log('[migrar] ' + ok + ' OK, ' + fail + ' fallidos de ' + rows.length);
  } catch(e) { console.warn('[migrar] Error:', e.message); }
}
let schemaRuntimePromise = null;

const limpiarRutServidor = (rut) => String(rut || '').replace(/[^0-9kK]/g, '').toUpperCase();
const validarRutServidor = (rut) => {
  const clean = limpiarRutServidor(rut);
  if (clean.length < 8 || clean.length > 9) return false;
  const cuerpo = clean.slice(0, -1);
  const dv = clean.slice(-1);
  if (!/^\d+$/.test(cuerpo)) return false;
  let suma = 0;
  let multiplicador = 2;
  for (let i = cuerpo.length - 1; i >= 0; i--) {
    suma += Number(cuerpo[i]) * multiplicador;
    multiplicador = multiplicador === 7 ? 2 : multiplicador + 1;
  }
  const resto = 11 - (suma % 11);
  const esperado = resto === 11 ? '0' : resto === 10 ? 'K' : String(resto);
  return dv === esperado;
};
const formatearRutServidor = (rut) => {
  const clean = limpiarRutServidor(rut);
  if (clean.length < 2) return clean;
  const cuerpo = clean.slice(0, -1).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${cuerpo}-${clean.slice(-1)}`;
};

async function ensureRuntimeSchema() {
  if (!pgPool) return;
  if (!schemaRuntimePromise) {
    schemaRuntimePromise = requirePg().query(`
      ALTER TABLE "comites" ADD COLUMN IF NOT EXISTS "tipo" text;
      ALTER TABLE "comites" ADD COLUMN IF NOT EXISTS "linea_tiempo" jsonb DEFAULT '{}'::jsonb;
      ALTER TABLE "comites" ADD COLUMN IF NOT EXISTS "directiva" jsonb DEFAULT '[]'::jsonb;
      ALTER TABLE "comites" ADD COLUMN IF NOT EXISTS "constructora" text;
      ALTER TABLE "comites" ADD COLUMN IF NOT EXISTS "profesional" text;
      ALTER TABLE "comites" ADD COLUMN IF NOT EXISTS "personalidad_juridica" text;
      ALTER TABLE "comites" ADD COLUMN IF NOT EXISTS "vencimiento" text;
      ALTER TABLE "personas" ADD COLUMN IF NOT EXISTS "linea_tiempo_csp" jsonb DEFAULT '{}'::jsonb;
      ALTER TABLE "personas" ADD COLUMN IF NOT EXISTS "pendiente_calificar" boolean DEFAULT false;
      ALTER TABLE "solicitudes" ADD COLUMN IF NOT EXISTS "calificacion_desmarque" text DEFAULT '';
      ALTER TABLE "solicitudes" ADD COLUMN IF NOT EXISTS "respuesta_serviu_estado" text DEFAULT '';
      ALTER TABLE "archivos_solicitante" ADD COLUMN IF NOT EXISTS "data_url" text;
      ALTER TABLE "archivos_solicitante" ADD COLUMN IF NOT EXISTS "mime_type" text;
      ALTER TABLE "archivos_solicitante" ADD COLUMN IF NOT EXISTS "r2_key" text;
      ALTER TABLE "archivos_solicitante" ADD COLUMN IF NOT EXISTS "r2_bucket" text;
      ALTER TABLE "archivos_solicitante" ADD COLUMN IF NOT EXISTS "storage_fuente" text;
      ALTER TABLE "visitas" ADD COLUMN IF NOT EXISTS "siguiente_paso" text;
      ALTER TABLE "visitas" ADD COLUMN IF NOT EXISTS "fecha_compromiso" text;
      CREATE INDEX IF NOT EXISTS "idx_audit_log_accion_creado" ON "audit_log" ("accion", "creado" DESC);
      CREATE INDEX IF NOT EXISTS "idx_visitas_persona_fecha" ON "visitas" ("persona_id", "fecha" DESC);
      CREATE TABLE IF NOT EXISTS "revisiones_abogado" (
        "id" text PRIMARY KEY,
        "persona_id" text NOT NULL,
        "solicitud_id" text,
        "programa_id" text NOT NULL DEFAULT 'csp_rural',
        "comite" text,
        "codigo_comite" text,
        "fecha" text NOT NULL,
        "profesional" text NOT NULL,
        "cedula_color" boolean DEFAULT false,
        "cedula_vigente" boolean DEFAULT false,
        "dominio_tipo" text,
        "dominio_otro" text,
        "dominio_detalle" jsonb DEFAULT '{}'::jsonb,
        "dominio_estado" text,
        "dominio_nota" text,
        "avaluo_estado" text,
        "avaluo_nota" text,
        "ruralidad_estado" text,
        "ruralidad_nota" text,
        "creado" timestamptz DEFAULT now(),
        "actualizado" timestamptz DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS "idx_revisiones_abogado_persona"
        ON "revisiones_abogado" ("persona_id", "fecha");
    `).catch(err => {
      schemaRuntimePromise = null;
      throw err;
    });
  }
  await schemaRuntimePromise;
}
const columnasSelect = (select = '*') => {
  const limpio = String(select || '*').trim();
  if (!limpio || limpio === '*') return '*';
  return limpio.split(',').map(c => quoteIdent(c.trim())).join(', ');
};
const filtrosDesdeQuery = (query = {}) => {
  const filtros = [];
  Object.entries(query).forEach(([key, value]) => {
    // Formato 1: op[col]=valor (eq, neq, gte, lt)
    const match = key.match(/^(eq|neq|gte|lt)\[(.+)\]$/);
    if (match) { filtros.push({ op: match[1], col: match[2], value }); return; }
    // Formato 2: col=eq.valor (compatibilidad Supabase)
    if (typeof value === 'string' && value.startsWith('eq.')) {
      filtros.push({ op: 'eq', col: key, value: value.slice(3) });
    }
  });
  return filtros;
};
const OPERADORES_SQL = { eq: '=', neq: '<>', gte: '>=', lt: '<' };
const whereSql = (filtros = [], values = []) => {
  if (!filtros.length) return '';
  const partes = filtros.map(f => {
    const op = OPERADORES_SQL[f.op || 'eq'] || '=';
    values.push(f.value);
    return `${quoteIdent(f.col)} ${op} $${values.length}`;
  });
  return ' WHERE ' + partes.join(' AND ');
};

const COMITE_DESMARQUE = 'comite_desmarque';
const PROGRAMA_DESMARQUE = 'habitabilidad';
const NOMBRE_COMITE_DESMARQUE = 'DESMARQUE DE VIVIENDA';
const textoRegla = (v) => String(v || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toUpperCase()
  .trim();
const parseJsonSeguro = (v, fallback) => {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return fallback;
  try { return JSON.parse(v); } catch { return fallback; }
};
const docConVb = (doc = {}) => doc.vb === true || doc.vb === 'true' || doc.entregado === true;
const docNombreNorm = (doc = {}) => textoRegla(doc.nombre);
const valorDocTexto = (doc = {}) => textoRegla(doc.valor || doc.opcionSeleccionada || doc.etiqueta);
const respuestaServiuLista = (sol = {}) => {
  const docs = parseJsonSeguro(sol.documentos, []);
  const respuesta = docs.find(doc =>
    docNombreNorm(doc).includes('RESPUESTA') && docNombreNorm(doc).includes('SERVIU')
  );
  const texto = valorDocTexto(respuesta);
  return docConVb(respuesta) && (texto.includes('DESMARCADO') || texto.includes('APROBADO'));
};
async function solicitudDesmarquePersona(personaId) {
  if (!personaId) return null;
  const { rows } = await requirePg().query(
    `SELECT id, persona_id, programa_id, documentos
     FROM "solicitudes"
     WHERE persona_id=$1 AND programa_id=$2
     LIMIT 1`,
    [personaId, PROGRAMA_DESMARQUE]
  );
  return rows[0] || null;
}
async function personaTieneDesmarque(personaId) {
  return !!(await solicitudDesmarquePersona(personaId));
}
async function datosPersonaRegla(personaId) {
  if (!personaId) return null;
  const { rows } = await requirePg().query(
    `SELECT id, comite_id, estado_desmarque FROM "personas" WHERE id=$1 LIMIT 1`,
    [personaId]
  );
  return rows[0] || null;
}
async function validarDesmarqueListoParaSegundoPrograma(row = {}) {
  const personaId = row.persona_id || row.personaId;
  const programaId = row.programa_id || row.programaId;
  if (!personaId || !programaId || programaId === PROGRAMA_DESMARQUE) return;
  const solDesmarque = await solicitudDesmarquePersona(personaId);
  if (!solDesmarque) return;
  const persona = await datosPersonaRegla(personaId);
  const codigoDestino = row.codigo_comite || row.codigoComite || '';
  if (persona && persona.comite_id && persona.comite_id !== COMITE_DESMARQUE && String(persona.comite_id) !== String(codigoDestino)) {
    const err = new Error('Este desmarcado ya fue movido a otro programa y no puede moverse nuevamente.');
    err.status = 409;
    throw err;
  }
  const estadoDesmarcado = textoRegla(persona?.estado_desmarque) === 'DESMARCADO';
  if (!estadoDesmarcado && !respuestaServiuLista(solDesmarque)) {
    const err = new Error('No se puede mover desde Desmarque: falta completar el paso 9 (Respuesta SERVIU en DESMARCADO/APROBADO).');
    err.status = 409;
    throw err;
  }
}
async function normalizarSolicitudProgramaUnico(row = {}, upsert = false) {
  await validarDesmarqueListoParaSegundoPrograma(row);
  const personaId = row.persona_id || row.personaId;
  const programaId = row.programa_id || row.programaId;
  if (!personaId || !programaId) return row;
  const { rows: mismoPrograma } = await requirePg().query(
    `SELECT id FROM "solicitudes"
     WHERE persona_id=$1 AND programa_id=$2 AND id<>COALESCE($3, '')
     ORDER BY fecha DESC NULLS LAST, id DESC
     LIMIT 1`,
    [personaId, programaId, row.id || '']
  );
  if (mismoPrograma.length && upsert) return { ...row, id: mismoPrograma[0].id };
  if (mismoPrograma.length && !upsert) {
    const err = new Error('El solicitante ya tiene una solicitud activa para este programa.');
    err.status = 409;
    throw err;
  }
  if (programaId === PROGRAMA_DESMARQUE) return row;
  const { rows } = await requirePg().query(
    `SELECT id FROM "solicitudes"
     WHERE persona_id=$1 AND programa_id<>$2 AND id<>COALESCE($3, '')
     ORDER BY fecha DESC NULLS LAST, id DESC
     LIMIT 1`,
    [personaId, PROGRAMA_DESMARQUE, row.id || '']
  );
  if (rows.length && upsert) return { ...row, id: rows[0].id };
  if (rows.length && !upsert) {
    const err = new Error('El solicitante ya tiene un programa normal activo. Use mover/reemplazar, no agregar otro.');
    err.status = 409;
    throw err;
  }
  return row;
}
const aplicarOrdenRango = (query = {}, values = []) => {
  let sql = '';
  const orderCol = query.orderBy || query.order;
  const orderDir = (query.orderAsc === 'false' || query.ascending === 'false') ? 'DESC' : 'ASC';
  if (orderCol) {
    sql += ` ORDER BY ${quoteIdent(orderCol)} ${orderDir}`;
  }
  if (query.limit) {
    values.push(Number(query.limit));
    sql += ` LIMIT $${values.length}`;
  }
  if (query.from && query.to) {
    const from = Number(query.from);
    const to = Number(query.to);
    values.push(Math.max(0, to - from + 1));
    sql += ` LIMIT $${values.length}`;
    values.push(from);
    sql += ` OFFSET $${values.length}`;
  }
  return sql;
};

const aligerarDocumentoListado = (doc = {}) => {
  if (!doc || typeof doc !== 'object') return doc;
  const {
    archivoData,
    data,
    base64,
    contenido,
    buffer,
    ...resto
  } = doc;
  return resto;
};

const aligerarSolicitudListado = (sol = {}) => ({
  ...sol,
  documentos: Array.isArray(sol.documentos)
    ? sol.documentos.map(aligerarDocumentoListado)
    : []
});

async function pgSelect(table, query = {}) {
  validarTabla(table);
  await ensureRuntimeSchema();
  const filtros = filtrosDesdeQuery(query);
  if (table === 'solicitudes' && String(query.select || '*').trim() === '*') {
    const filtroId = filtros.find(f => f.col === 'id');
    if (filtroId) {
      const { rows } = await requirePg().query('SELECT * FROM "solicitudes" WHERE "id" = $1', [filtroId.value]);
      return rows;
    }
  }
  const values = [];
  let sql = `SELECT ${columnasSelect(query.select)} FROM ${quoteIdent(table)}`;
  sql += whereSql(filtros, values);
  if (table === 'archivos_solicitante' && String(query.soloDisponibles || '') === 'true') {
    sql += sql.includes(' WHERE ')
      ? ' AND (data_url IS NOT NULL OR r2_key IS NOT NULL)'
      : ' WHERE (data_url IS NOT NULL OR r2_key IS NOT NULL)';
  }
  sql += aplicarOrdenRango(query, values);
  const { rows } = await requirePg().query(sql, values);
  return rows;
}

async function pgSelectSolicitudesListado({ from = null, to = null } = {}) {
  const columnas = SOLICITUDES_SELECT_BASE.split(',').map(c => c.trim()).filter(Boolean);
  const values = [];
  const tieneRango = from !== null && to !== null && Number.isFinite(Number(from)) && Number.isFinite(Number(to));
  const rangoSql = tieneRango ? (() => {
    const inicio = Math.max(0, Number(from));
    const fin = Math.max(inicio, Number(to));
    values.push(fin - inicio + 1, inicio);
    return `LIMIT $1 OFFSET $2`;
  })() : '';
  const sql = `
    WITH pagina AS (
      SELECT ${[...columnas, 'documentos'].map(quoteIdent).join(', ')}
      FROM "solicitudes"
      ORDER BY "id" ASC
      ${rangoSql}
    )
    SELECT ${columnas.map(quoteIdent).join(', ')},
      COALESCE((
        SELECT jsonb_agg(doc - 'archivoData' - 'data' - 'base64' - 'contenido' - 'buffer')
        FROM jsonb_array_elements(COALESCE(pagina."documentos", '[]'::jsonb)) AS doc
      ), '[]'::jsonb) AS documentos
    FROM pagina
    ORDER BY "id" ASC
  `;
  const { rows } = await requirePg().query(sql, values);
  return rows;
}

async function pgInsert(table, rows = [], { upsert = false } = {}) {
  validarTabla(table);
  await ensureRuntimeSchema();
  let lista = Array.isArray(rows) ? rows : [rows];
  if (!lista.length) return [];
  if (table === 'archivos_solicitante') validarCarpetaDocumentoNormal(lista);
  if (table === 'personas') {
    lista = lista.map(row => {
      if (!Object.prototype.hasOwnProperty.call(row || {}, 'rut')) return row;
      if (!validarRutServidor(row.rut)) {
        const err = new Error('La cédula de identidad no es válida. No se guardó el registro.');
        err.status = 400;
        throw err;
      }
      return { ...row, rut: formatearRutServidor(row.rut) };
    });
  }
  if (table === 'solicitudes') {
    lista = [];
    for (const row of (Array.isArray(rows) ? rows : [rows])) {
      lista.push(await normalizarSolicitudProgramaUnico(row || {}, upsert));
    }
  }
  const keys = [...new Set(lista.flatMap(row => Object.keys(row || {})))];
  if (!keys.length) return [];
  const values = [];
  const valueSql = lista.map((row, rowIdx) => {
    const placeholders = keys.map((key, colIdx) => {
      const value = row[key];
      values.push(value && typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value);
      return `$${rowIdx * keys.length + colIdx + 1}`;
    });
    return `(${placeholders.join(', ')})`;
  }).join(', ');
  const permitirArchivoNormal = table === 'archivos_solicitante'
    ? ` WHERE NOT starts_with(COALESCE(archivos_solicitante.carpeta, ''), '${CARPETA_CARTAS_RENUNCIA}')`
    : '';
  const updateSql = upsert && keys.includes('id')
    ? ` ON CONFLICT (id) DO UPDATE SET ${keys.filter(k => k !== 'id').map(k => `${quoteIdent(k)} = EXCLUDED.${quoteIdent(k)}`).join(', ')}`
    : '';
  const sql = `INSERT INTO ${quoteIdent(table)} (${keys.map(quoteIdent).join(', ')}) VALUES ${valueSql}${updateSql ? updateSql + permitirArchivoNormal : ''} RETURNING *`;
  const { rows: inserted } = await requirePg().query(sql, values);
  return inserted;
}

const toSnake = s => s.replace(/([A-Z])/g, m => '_' + m.toLowerCase());
async function pgUpdate(table, filtros = [], valuesObj = {}) {
  valuesObj = Object.fromEntries(Object.entries(valuesObj).map(([k,v]) => [toSnake(k), v]));
  validarTabla(table);
  await ensureRuntimeSchema();
  if (!filtros.length) throw new Error('Update sin filtros bloqueado.');
  if (table === 'archivos_solicitante') validarCarpetaDocumentoNormal([valuesObj]);
  const keys = Object.keys(valuesObj || {});
  if (!keys.length) return [];
  const values = [];
  const setSql = keys.map(key => {
    const value = valuesObj[key];
    values.push(value && typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value);
    return `${quoteIdent(key)} = $${values.length}`;
  }).join(', ');
  let sql = `UPDATE ${quoteIdent(table)} SET ${setSql}`;
  sql += whereSql(filtros, values);
  if (table === 'archivos_solicitante') sql += excluirCartasRenuncia;
  sql += ' RETURNING *';
  const { rows } = await requirePg().query(sql, values);
  return rows;
}

async function pgDelete(table, filtros = []) {
  validarTabla(table);
  if (table === 'personas') return eliminarPersonaSinActividad(filtros);
  await ensureRuntimeSchema();
  if (!filtros.length) throw new Error('Delete sin filtros bloqueado.');
  const values = [];
  let sql = `DELETE FROM ${quoteIdent(table)}`;
  sql += whereSql(filtros, values);
  if (table === 'archivos_solicitante') sql += excluirCartasRenuncia;
  sql += ' RETURNING *';
  const { rows } = await requirePg().query(sql, values);
  return rows;
}

async function eliminarPersonaSinActividad(filtros) {
  const filtro = Array.isArray(filtros) && filtros.length === 1 ? filtros[0] : null;
  if (filtro?.col !== 'id' || (filtro.op && filtro.op !== 'eq') ||
      typeof filtro.value !== 'string' || !filtro.value.trim()) {
    const error = new Error('Indique el ID de un único solicitante.');
    error.status = 400;
    throw error;
  }

  const cliente = await requirePg().connect();
  try {
    await cliente.query('BEGIN');
    await cliente.query("SET LOCAL lock_timeout = '5s'");
    await cliente.query('LOCK TABLE personas IN ROW EXCLUSIVE MODE');
    await cliente.query('LOCK TABLE solicitudes IN SHARE MODE');
    const { rows: [persona] } = await cliente.query(
      `SELECT p.id, (
        btrim(coalesce(p.comite_id::text, '')) <> ''
        OR btrim(coalesce(p.comite, '')) <> ''
        OR EXISTS (SELECT 1 FROM solicitudes s WHERE s.persona_id = p.id)
      ) AS activa
      FROM personas p WHERE p.id = $1 FOR UPDATE OF p`,
      [filtro.value]
    );
    if (persona?.activa) {
      const error = new Error('No se puede eliminar un solicitante con comité asignado o solicitudes registradas.');
      error.status = 409;
      throw error;
    }
    if (!persona) {
      const error = new Error('El solicitante ya no está registrado.');
      error.status = 404;
      throw error;
    }
    const { rows } = await cliente.query('DELETE FROM personas WHERE id = $1 RETURNING *', [persona.id]);
    await cliente.query('COMMIT');
    return rows;
  } catch (error) {
    await cliente.query('ROLLBACK');
    throw error;
  } finally {
    cliente.release();
  }
}

async function cargarSolicitudesServidor(opts = {}) {
  if (pgPool) {
    return pgSelectSolicitudesListado(opts);
  }
  const pageSize = 100;
  const todas = [];
  for (let inicio = 0; ; inicio += pageSize) {
    const { data, error } = await timeout(
      supabaseServer.from('solicitudes').select(SOLICITUDES_SELECT_LISTADO).range(inicio, inicio + pageSize - 1),
      10000,
      'Tiempo agotado cargando solicitudes'
    );
    if (error) throw error;
    todas.push(...(data || []).map(aligerarSolicitudListado));
    if (!data || data.length < pageSize) break;
  }
  return todas;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS datos (
    clave TEXT PRIMARY KEY,
    valor TEXT NOT NULL,
    actualizado TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS actividades (
    id TEXT PRIMARY KEY,
    personaId TEXT NOT NULL,
    fecha TEXT,
    detalle TEXT,
    solicitud TEXT,
    creado TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS archivos (
    id TEXT PRIMARY KEY,
    carpeta TEXT NOT NULL,
    nombre TEXT NOT NULL,
    creado TEXT DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_archivos_carpeta ON archivos(carpeta);
`);

const segmentoR2Dinamico = (valor = '', fallback = 'sin_dato') =>
  r2FolderSegment(String(valor || '').replace(/_/g, ' '), fallback);

const resolverDestinoR2Documento = async ({ personaId, carpeta = '', programaId = '', codigoComite = '', comite = '' }) => {
  const { rows: personas } = await requirePg().query(
    'SELECT id, nombre, rut FROM personas WHERE id=$1 LIMIT 1',
    [personaId]
  );
  const persona = personas[0] || { id: personaId, nombre: '', rut: '' };
  const { rows: solicitudes } = await requirePg().query(
    `SELECT id, programa_id, comite, codigo_comite
     FROM solicitudes WHERE persona_id=$1`,
    [personaId]
  );
  const carpetaNorm = textoRegla(carpeta);
  let solicitud = solicitudes.find(s =>
    programaId && String(s.programa_id || '') === String(programaId) &&
    (!codigoComite || String(s.codigo_comite || '') === String(codigoComite))
  );
  if (!solicitud) {
    solicitud = solicitudes
      .map(s => {
        const codigo = textoRegla(s.codigo_comite);
        const programa = textoRegla(s.programa_id);
        const nombreComite = textoRegla(s.comite);
        let puntaje = 0;
        if (codigo && carpetaNorm.includes(codigo)) puntaje += 20;
        if (programa && carpetaNorm.includes(programa)) puntaje += 10;
        if (programa === 'CSP RURAL' && carpetaNorm.includes('RURAL')) puntaje += 8;
        if (programa === 'CSP URBANO' && carpetaNorm.includes('URBANO')) puntaje += 8;
        if (programa === 'HABITABILIDAD' && carpetaNorm.includes('DESMARQUE')) puntaje += 8;
        if (nombreComite && carpetaNorm.includes(nombreComite)) puntaje += 5;
        return { solicitud: s, puntaje };
      })
      .sort((a, b) => b.puntaje - a.puntaje)[0];
    solicitud = solicitud?.puntaje > 0 ? solicitud.solicitud : null;
  }
  if (!solicitud && solicitudes.length === 1) solicitud = solicitudes[0];

  const programaFinal = String(programaId || solicitud?.programa_id || 'sin_programa').trim();
  const codigoFinal = String(codigoComite || solicitud?.codigo_comite || 'sin_comite').trim();
  const comiteFinal = String(comite || solicitud?.comite || codigoFinal).trim();
  const rutSegmento = r2FolderSegment(persona.rut || persona.id, String(persona.id || 'solicitante'));
  const nombreSegmento = r2FolderSegment(persona.nombre, 'solicitante');
  const prefix = [
    'programas',
    segmentoR2Dinamico(programaFinal, 'sin_programa'),
    'comites',
    segmentoR2Dinamico(codigoFinal || comiteFinal, 'sin_comite'),
    `${rutSegmento}_${nombreSegmento}`,
  ].join('/');
  return {
    persona,
    solicitud,
    programaId: programaFinal,
    codigoComite: codigoFinal,
    comite: comiteFinal,
    prefix,
  };
};

const carpetaPertenecePrograma = (carpeta = '', programaId = '', codigos = []) => {
  const texto = textoRegla(carpeta).replace(/_/g, ' ');
  const programa = textoRegla(programaId).replace(/_/g, ' ');
  if (programa === 'CSP RURAL') return texto.includes('RURAL') && !texto.includes('DESMARQUE');
  if (programa === 'CSP URBANO') return texto.includes('URBANO');
  if (programa === 'HABITABILIDAD') return texto.includes('DESMARQUE') || texto.includes('HABITABILIDAD');
  if (programa && texto.includes(programa)) return true;
  return codigos
    .map(codigo => textoRegla(codigo).replace(/_/g, ' '))
    .filter(Boolean)
    .some(codigo => texto.includes(codigo));
};

const sincronizarDocumentosSolicitudR2 = async (solicitud = {}, codigosOrigen = []) => {
  const personaId = String(solicitud.persona_id || solicitud.personaId || '').trim();
  const programaId = String(solicitud.programa_id || solicitud.programaId || '').trim();
  const codigoComite = String(solicitud.codigo_comite || solicitud.codigoComite || '').trim();
  if (!personaId || !programaId || !codigoComite || !r2Disponible()) {
    return { ok: true, omitido: true, sincronizados: 0 };
  }
  const destino = await resolverDestinoR2Documento({
    personaId,
    programaId,
    codigoComite,
    comite: solicitud.comite || '',
  });
  const { rows } = await requirePg().query(
    `SELECT id, persona_id, nombre, carpeta, data_url, mime_type, r2_key, r2_bucket
     FROM archivos_solicitante
     WHERE persona_id=$1
       AND nombre IS NOT NULL
       AND (data_url IS NOT NULL OR r2_key IS NOT NULL)
     ORDER BY id`,
    [personaId]
  );
  const codigos = [...new Set([codigoComite, ...codigosOrigen].filter(Boolean))];
  const candidatos = rows.filter(row => carpetaPertenecePrograma(row.carpeta, programaId, codigos));
  let sincronizados = 0;
  const errores = [];
  for (const row of candidatos) {
    try {
      const key = r2ObjectKey(destino.prefix, row.nombre);
      if (row.r2_key !== key || row.r2_bucket !== R2_BUCKET_DEFINITIVO) {
        let buffer;
        let mimeType = row.mime_type || r2MimeFromName(row.nombre);
        if (row.data_url) {
          buffer = dataUrlABuffer(row.data_url);
        } else {
          const origen = await obtenerBufferR2(row.r2_key, row.r2_bucket);
          buffer = origen.buffer;
          mimeType = origen.mimeType || mimeType;
        }
        if (!buffer?.length) throw new Error('Documento sin contenido.');
        await r2Client().send(new PutObjectCommand({
          Bucket: R2_BUCKET_DEFINITIVO,
          Key: key,
          Body: buffer,
          ContentType: mimeType,
        }));
        await requirePg().query(
          `UPDATE archivos_solicitante
           SET r2_key=$1, r2_bucket=$2, storage_fuente=$3
           WHERE id=$4`,
          [key, R2_BUCKET_DEFINITIVO, 'Cloudflare R2 + Render PostgreSQL', row.id]
        );
        sincronizados += 1;
      }
    } catch (e) {
      errores.push({ id: row.id, nombre: row.nombre, error: e.message });
      await requirePg().query(
        `UPDATE archivos_solicitante
         SET storage_fuente=$1
         WHERE id=$2`,
        ['Render PostgreSQL (pendiente R2)', row.id]
      ).catch(() => {});
    }
  }
  return { ok: errores.length === 0, sincronizados, errores };
};

// Ruta para guardar archivo como base64 directo en PostgreSQL (sin disco)
app.post('/api/archivo-base64', async (req, res) => {
  try {
    const { persona_id, nombre, carpeta, data_url, mime_type, programa_id, codigo_comite, comite } = req.body || {};
    validarCarpetaDocumentoNormal([{ carpeta }]);
    if (!persona_id || !nombre || !data_url) {
      return res.status(400).json({ error: 'Faltan campos: persona_id, nombre, data_url' });
    }
    if (!pgPool) return res.status(503).json({ error: 'Sin PostgreSQL' });
    await ensureRuntimeSchema(); // garantiza columnas data_url y mime_type
    const archivoId = archivoRegistroId(persona_id, carpeta || '', nombre);
    const { rows: existentes } = await requirePg().query(
      'SELECT data_url FROM archivos_solicitante WHERE id=$1 LIMIT 1',
      [archivoId]
    );
    const existente = existentes[0] || null;
    let r2Key = null;
    let r2Error = '';
    try {
      const destino = await resolverDestinoR2Documento({
        personaId: persona_id,
        carpeta,
        programaId: programa_id,
        codigoComite: codigo_comite,
        comite,
      });
      r2Key = r2ObjectKey(destino.prefix, nombre);
      const buffer = dataUrlABuffer(data_url);
      if (!buffer.length) throw new Error('El documento no contiene datos.');
      await r2Client().send(new PutObjectCommand({
        Bucket: R2_BUCKET_DEFINITIVO,
        Key: r2Key,
        Body: buffer,
        ContentType: mime_type || r2MimeFromName(nombre),
      }));
    } catch (e) {
      r2Key = null;
      r2Error = e.message || 'No se pudo sincronizar con R2.';
      console.warn('[archivo-base64 R2 pendiente]', nombre, persona_id, r2Error);
    }
    // Regla para documentos nuevos: si R2 confirmo, PostgreSQL guarda solo metadatos.
    // Los respaldos data_url historicos existentes nunca se eliminan.
    const dataUrlPostgres = existente?.data_url || (r2Key ? null : data_url);
    await requirePg().query(
      `INSERT INTO archivos_solicitante
         (id, persona_id, nombre, carpeta, data_url, mime_type, r2_key, r2_bucket, storage_fuente)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(id) DO UPDATE SET
         data_url=EXCLUDED.data_url,
         mime_type=EXCLUDED.mime_type,
         carpeta=EXCLUDED.carpeta,
         r2_key=COALESCE(EXCLUDED.r2_key, archivos_solicitante.r2_key),
         r2_bucket=COALESCE(EXCLUDED.r2_bucket, archivos_solicitante.r2_bucket),
         storage_fuente=EXCLUDED.storage_fuente`,
      [
        archivoId,
        persona_id,
        nombre,
        carpeta || '',
        dataUrlPostgres,
        mime_type || 'application/octet-stream',
        r2Key,
        r2Key ? R2_BUCKET_DEFINITIVO : null,
        r2Key ? 'Cloudflare R2 + Render PostgreSQL' : 'Render PostgreSQL (pendiente R2)',
      ]
    );
    // Registrar en SQLite también
    try { db.prepare('INSERT OR REPLACE INTO archivos (id, carpeta, nombre) VALUES (?, ?, ?)').run((carpeta||'') + '/' + nombre, carpeta||'', nombre); } catch {}
    await registrarAuditoriaAutomatica(req, 'api_upsert', 'archivos_solicitante', [{
      id: archivoId,
      persona_id,
      nombre,
      carpeta: carpeta || '',
    }], { campos: ['nombre', 'carpeta', 'data_url', 'mime_type'] });
    console.log('[archivo-base64] Guardado en PG:', nombre, 'persona:', persona_id);
    res.json({
      ok: true,
      nombre,
      r2: !!r2Key,
      r2_key: r2Key,
      r2_bucket: r2Key ? R2_BUCKET_DEFINITIVO : null,
      pendiente_r2: !r2Key,
      respaldo_postgres_base64: !!dataUrlPostgres,
      advertencia: r2Error || null,
    });
  } catch(e) {
    console.error('[archivo-base64] Error:', e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// Diagnóstico del sistema de archivos
app.get('/api/diagnostico', async (req, res) => {
  const info = { pgConectado: !!pgPool, tablas: {}, disco: {} };
  if (pgPool) {
    try {
      const { rows } = await requirePg().query(
        `SELECT 
          (SELECT COUNT(*) FROM archivos_solicitante) as total_archivos,
          (SELECT COUNT(*) FROM archivos_solicitante WHERE data_url IS NOT NULL) as con_data_url,
          (SELECT COUNT(*) FROM archivos_solicitante WHERE data_url IS NULL) as sin_data_url`
      );
      info.tablas = rows[0];
    } catch(e) { info.tablas = { error: e.message }; }
  }
  try {
    const contarArchivos = (dir) => {
      let n = 0;
      try { for (const f of require('fs').readdirSync(dir, {withFileTypes:true})) {
        if (f.isFile()) n++; else if (f.isDirectory()) n += contarArchivos(require('path').join(dir,f.name));
      }} catch {}
      return n;
    };
    info.disco = { archivos_en_repo: contarArchivos(docsDir) };
  } catch {}
  res.json(info);
});

// Endpoint manual para forzar migración (GET y POST para facilitar uso desde browser)
app.get('/api/migrar-archivos', async (req, res) => {
  migrarArchivosGitAPG().catch(e => console.warn('[migrar-git manual]', e.message));
  migrarArchivosSuapabaseAPG().catch(e => console.warn('[migrar-supa manual]', e.message));
  res.json({ ok: true, mensaje: 'Migración iniciada en segundo plano — revisa los logs del servidor' });
});
app.post('/api/migrar-archivos', async (req, res) => {
  migrarArchivosGitAPG().catch(e => console.warn('[migrar-git manual]', e.message));
  migrarArchivosSuapabaseAPG().catch(e => console.warn('[migrar-supa manual]', e.message));
  res.json({ ok: true, mensaje: 'Migración iniciada en segundo plano' });
});

app.get('/api/bootstrap', async (req, res) => {
  try {
    if (pgPool) {
      const [comites, personas, programasCustom] = await Promise.all([
        pgSelect('comites'),
        pgSelect('personas'),
        pgSelect('programas_custom')
      ]);
      cacheBootstrap = { comites, personas, programasCustom, actualizado: new Date().toISOString(), fuente: 'render_postgres' };
      return res.json({ ok: true, ...cacheBootstrap });
    }
    const [comitesRes, personasRes, programasRes] = await timeout(Promise.all([
      supabaseServer.from('comites').select('*'),
      supabaseServer.from('personas').select('*'),
      supabaseServer.from('programas_custom').select('*')
    ]), 10000, 'Tiempo agotado cargando datos base');
    const errores = [comitesRes, personasRes, programasRes].map(r => r.error && r.error.message).filter(Boolean);
    if (errores.length) throw new Error(errores.join(' | '));
    cacheBootstrap = {
      comites: comitesRes.data || [],
      personas: personasRes.data || [],
      programasCustom: programasRes.data || [],
      actualizado: new Date().toISOString()
    };
    res.json({ ok: true, ...cacheBootstrap });
  } catch (e) {
    if (cacheBootstrap) return res.json({ ok: true, cache: true, ...cacheBootstrap });
    res.status(504).json({ ok: false, error: e.message });
  }
});

app.get('/api/solicitudes', async (req, res) => {
  try {
    const tieneRango = req.query.from !== undefined && req.query.to !== undefined;
    const solicitudes = await cargarSolicitudesServidor({
      from: tieneRango ? req.query.from : null,
      to: tieneRango ? req.query.to : null,
    });
    const payload = { solicitudes, actualizado: new Date().toISOString() };
    if (!tieneRango) cacheSolicitudes = payload;
    res.json({ ok: true, paginado: tieneRango, ...payload });
  } catch (e) {
    if (cacheSolicitudes) return res.json({ ok: true, cache: true, ...cacheSolicitudes });
    res.status(504).json({ ok: false, error: e.message });
  }
});

const usuarioAuditoriaDesdeReq = (req) => ({
  id: req.get('X-Serviu-User-Id') || '',
  username: req.get('X-Serviu-Username') || '',
  nombre: req.get('X-Serviu-User-Name') || '',
});
const resumenValoresAuditoria = (values = {}) => {
  const omitidos = new Set(['documentos', 'data_url', 'archivoData', 'base64', 'contenido', 'buffer']);
  return Object.keys(values || {}).filter(k => !omitidos.has(k));
};
const primerTextoAuditoria = (...valores) => {
  for (const valor of valores) {
    const texto = String(valor || '').trim();
    if (texto) return texto;
  }
  return '';
};
const detalleHumanoAuditoriaAutomatica = (accion, tabla, filas = [], detalle = {}) => {
  const primero = Array.isArray(filas) ? (filas[0] || {}) : (filas || {});
  const solicitante = primerTextoAuditoria(
    primero.solicitante,
    primero.persona,
    tabla === 'archivos_solicitante' ? '' : primero.nombre,
    primero.persona_nombre,
    primero.personaNombre,
    detalle.solicitante,
    detalle.persona
  );
  const documento = primerTextoAuditoria(primero.nombre_archivo, primero.nombre, primero.archivo, detalle.documento);
  const programa = primerTextoAuditoria(primero.programa_nombre, primero.programaNombre, primero.programa_id, primero.programaId, detalle.programa);
  const campos = Array.isArray(detalle.campos) ? detalle.campos.filter(Boolean) : [];
  let resumen = '';
  if (tabla === 'personas') {
    if (accion === 'api_insert' || accion === 'api_upsert') resumen = `Solicitante guardado${solicitante ? `: ${solicitante}` : ''}`;
    if (accion === 'api_update') resumen = `Solicitante actualizado${solicitante ? `: ${solicitante}` : ''}${campos.length ? ` | Campos: ${campos.join(', ')}` : ''}`;
    if (accion === 'api_delete') resumen = `Solicitante eliminado${solicitante ? `: ${solicitante}` : ''}`;
  } else if (tabla === 'solicitudes') {
    if (accion === 'api_insert' || accion === 'api_upsert') resumen = `Solicitud guardada${solicitante ? ` para ${solicitante}` : ''}${programa ? ` | Programa: ${programa}` : ''}`;
    if (accion === 'api_update') resumen = `Solicitud/documentos actualizados${solicitante ? ` para ${solicitante}` : ''}${programa ? ` | Programa: ${programa}` : ''}${campos.length ? ` | Campos: ${campos.join(', ')}` : ''}`;
    if (accion === 'api_delete') resumen = `Solicitud eliminada${solicitante ? ` para ${solicitante}` : ''}${programa ? ` | Programa: ${programa}` : ''}`;
  } else if (tabla === 'archivos_solicitante') {
    if (accion === 'api_delete') resumen = `Documento enviado a papelera${documento ? `: ${documento}` : ''}${solicitante ? ` | Solicitante: ${solicitante}` : ''}`;
    else resumen = `Documento guardado${documento ? `: ${documento}` : ''}${solicitante ? ` | Solicitante: ${solicitante}` : ''}`;
  }
  return { resumen, solicitante, documento, programa };
};
async function registrarAuditoriaAutomatica(req, accion, tabla, data = [], detalle = {}) {
  if (!pgPool || tabla === 'audit_log') return;
  try {
    const user = usuarioAuditoriaDesdeReq(req);
    const uid = String(user.id || '');
    const esUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uid);
    const filas = Array.isArray(data) ? data : [data].filter(Boolean);
    const humano = detalleHumanoAuditoriaAutomatica(accion, tabla, filas, detalle);
    const payload = {
      tabla,
      cantidad: filas.length,
      ids: filas.map(r => r?.id).filter(Boolean).slice(0, 20),
      ...humano,
      ...detalle,
    };
    const result = await requirePg().query(
      `INSERT INTO audit_log(user_id, usuario, accion, entidad, entidad_id, detalle)
       SELECT u.id, u.nombre, $3, $4, $5, COALESCE($6::jsonb, '{}'::jsonb)
       FROM app_users u
       WHERE u.activo = true
         AND (
           ($1::boolean = true AND u.id = $2::uuid)
           OR lower(u.username) = lower(trim(COALESCE($7, '')))
           OR lower(u.nombre) = lower(trim(COALESCE($8, '')))
         )
       ORDER BY CASE WHEN $1::boolean = true AND u.id = $2::uuid THEN 0 ELSE 1 END
       LIMIT 1`,
      [
        esUuid,
        esUuid ? uid : null,
        accion,
        tabla,
        payload.ids?.[0] || '',
        JSON.stringify(payload),
        user.username,
        user.nombre,
      ]
    );
    if (!result.rowCount) console.warn('[auditoria auto] Usuario no encontrado para', accion, tabla);
  } catch (e) {
    console.warn('[auditoria auto]', e.message);
  }
}

app.get('/api/db/:table', async (req, res) => {
  try {
    const data = await pgSelect(req.params.table, req.query);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.post('/api/db/:table/insert', async (req, res) => {
  try {
    if (req.params.table === 'revisiones_abogado') {
      await ensureRuntimeSchema();
      const filas = Array.isArray(req.body?.rows || req.body) ? (req.body?.rows || req.body) : [req.body?.rows || req.body];
      for (const fila of filas.filter(Boolean)) {
        const { rows } = await requirePg().query(
          'SELECT id FROM "revisiones_abogado" WHERE "persona_id" = $1 AND "solicitud_id" IS NOT DISTINCT FROM $2 AND "programa_id" = $3 LIMIT 1',
          [fila.persona_id, fila.solicitud_id || null, fila.programa_id || 'csp_rural']
        );
        if (rows.length) return res.status(409).json({ ok: false, error: 'La revisión abogado ya existe. Debe editar la revisión registrada.' });
      }
    }
    const data = await pgInsert(req.params.table, req.body?.rows || req.body || []);
    cacheBootstrap = null;
    if (req.params.table === 'solicitudes') cacheSolicitudes = null;
    await registrarAuditoriaAutomatica(req, 'api_insert', req.params.table, data);
    res.json({ ok: true, data });
    if (req.params.table === 'solicitudes') {
      setImmediate(() => Promise.allSettled(
        data.map(row => sincronizarDocumentosSolicitudR2(row))
      ).catch(e => console.warn('[sincronizacion R2 solicitud insert]', e.message)));
    }
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.post('/api/db/:table/upsert', async (req, res) => {
  try {
    const data = await pgInsert(req.params.table, req.body?.rows || req.body || [], { upsert: true });
    cacheBootstrap = null;
    if (req.params.table === 'solicitudes') cacheSolicitudes = null;
    await registrarAuditoriaAutomatica(req, 'api_upsert', req.params.table, data);
    res.json({ ok: true, data });
    if (req.params.table === 'solicitudes') {
      setImmediate(() => Promise.allSettled(
        data.map(row => sincronizarDocumentosSolicitudR2(row))
      ).catch(e => console.warn('[sincronizacion R2 solicitud upsert]', e.message)));
    }
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.patch('/api/db/:table/update', async (req, res) => {
  try {
    const filtros = req.body?.filters || [];
    let valores = { ...(req.body?.values || {}) };
    if (req.params.table === 'personas' && Object.prototype.hasOwnProperty.call(valores, 'rut')) {
      if (req.body?.permitir_cambio_rut !== true) {
        return res.status(409).json({ ok: false, error: 'El RUT está protegido. Use exclusivamente la opción Editar cédula.' });
      }
      if (!validarRutServidor(valores.rut)) {
        return res.status(400).json({ ok: false, error: 'La cédula de identidad no es válida.' });
      }
      const rutCanonico = limpiarRutServidor(valores.rut);
      const filtroId = filtros.find(f => String(f?.col || '') === 'id' && (!f?.op || f.op === 'eq'));
      const { rows: duplicados } = await requirePg().query(
        `SELECT id,nombre FROM personas
         WHERE regexp_replace(upper(COALESCE(rut,'')), '[^0-9K]', '', 'g')=$1
           AND ($2::text IS NULL OR id::text<>$2::text)
         LIMIT 1`,
        [rutCanonico, filtroId?.value == null ? null : String(filtroId.value)]
      );
      if (duplicados.length) {
        return res.status(409).json({ ok: false, error: `La cédula ya pertenece a ${duplicados[0].nombre || 'otro solicitante'}.` });
      }
      valores.rut = formatearRutServidor(valores.rut);
    }
    let solicitudesAntes = [];
    if (req.params.table === 'solicitudes') {
      const filtrosAntes = filtros;
      const valuesAntes = [];
      let sqlAntes = 'SELECT persona_id, programa_id, codigo_comite FROM solicitudes';
      sqlAntes += whereSql(filtrosAntes, valuesAntes);
      solicitudesAntes = (await requirePg().query(sqlAntes, valuesAntes)).rows;
    }
    const data = await pgUpdate(req.params.table, filtros, valores);
    cacheBootstrap = null;
    if (req.params.table === 'solicitudes') cacheSolicitudes = null;
    await registrarAuditoriaAutomatica(req, 'api_update', req.params.table, data, {
      filtros,
      campos: resumenValoresAuditoria(valores),
    });
    res.json({ ok: true, data });
    if (req.params.table === 'solicitudes') {
      setImmediate(() => Promise.allSettled(
        data.map(row => {
          const anteriores = solicitudesAntes
            .filter(anterior =>
              String(anterior.persona_id || '') === String(row.persona_id || '') &&
              String(anterior.programa_id || '') === String(row.programa_id || '')
            )
            .map(anterior => anterior.codigo_comite)
            .filter(Boolean);
          return sincronizarDocumentosSolicitudR2(row, anteriores);
        })
      ).catch(e => console.warn('[sincronizacion R2 solicitud update]', e.message)));
    }
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.delete('/api/db/:table/delete', async (req, res) => {
  try {
    if (req.params.table === 'comites') {
      return res.status(403).json({ ok: false, error: 'Para eliminar un comité, confirme la clave desde Gestión de comités.' });
    }
    const data = await pgDelete(req.params.table, req.body?.filters || []);
    cacheBootstrap = null;
    if (req.params.table === 'solicitudes') cacheSolicitudes = null;
    await registrarAuditoriaAutomatica(req, 'api_delete', req.params.table, data, {
      filtros: req.body?.filters || [],
    });
    res.json({ ok: true, data });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

// Informe acotado de auditoria: documentos subidos y ultima visita del solicitante.
// Evita descargar la tabla audit_log completa y no incluye modificaciones generales.
app.post('/api/auditoria/informe-documentos-visitas', async (req, res) => {
  try {
    validarAdmin(req.body?.admin_key);
    await ensureRuntimeSchema();
    const fechaInicio = String(req.body?.fecha_inicio || '').trim();
    const fechaTermino = String(req.body?.fecha_termino || fechaInicio).trim();
    const usuarioId = String(req.body?.usuario_id || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaInicio) || !/^\d{4}-\d{2}-\d{2}$/.test(fechaTermino)) {
      return res.status(400).json({ ok: false, error: 'Las fechas de auditoria no son validas.' });
    }
    const { rows } = await requirePg().query(
      `SELECT
         a.id,
         a.creado,
         a.user_id,
         COALESCE(NULLIF(a.usuario, ''), 'Usuario no identificado') AS usuario,
         COALESCE(NULLIF(a.detalle->>'solicitante', ''), NULLIF(p.nombre, ''), 'Solicitante no identificado') AS solicitante,
         COALESCE(NULLIF(a.detalle->>'archivo', ''), NULLIF(a.detalle->>'documento', ''), 'Documento no identificado') AS documento,
         a.entidad_id AS persona_id,
         v.fecha AS visita_fecha,
         v.profesional AS visita_profesional,
         v.solicitud AS visita_detalles,
         v.compromiso AS visita_compromiso,
         v.docs_recibidos AS visita_documentos_recibidos,
         v.siguiente_paso,
         v.fecha_compromiso
       FROM audit_log a
       LEFT JOIN personas p ON p.id::text = a.entidad_id::text
       LEFT JOIN LATERAL (
         SELECT fecha, profesional, solicitud, compromiso, docs_recibidos, siguiente_paso, fecha_compromiso
         FROM visitas
         WHERE persona_id::text = a.entidad_id::text
         ORDER BY NULLIF(fecha, '') DESC NULLS LAST, id DESC
         LIMIT 1
       ) v ON true
       WHERE a.accion = 'subir_documento'
         AND a.creado >= $1::date
         AND a.creado < ($2::date + INTERVAL '1 day')
         AND ($3 = '' OR a.user_id::text = $3)
       ORDER BY a.creado DESC
       LIMIT 5000`,
      [fechaInicio, fechaTermino, usuarioId === 'todos' ? '' : usuarioId]
    );
    res.json({ ok: true, data: rows });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

const nombreSeguroZip = (nombre = '', fallback = 'archivo') => {
  const limpio = path.basename(String(nombre || '').replace(/\\/g, '/')).trim();
  return limpio || fallback;
};
const carpetaSeguraZip = (persona = {}) => {
  return String(persona.nombre || 'SIN NOMBRE')
    .toUpperCase()
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'SIN NOMBRE';
};
const bufferDesdeDataUrl = (dataUrl = '') => {
  const texto = String(dataUrl || '');
  if (!texto.startsWith('data:')) return Buffer.from(texto);
  const coma = texto.indexOf(',');
  if (coma === -1) return Buffer.alloc(0);
  const header = texto.slice(0, coma).toLowerCase();
  const data = texto.slice(coma + 1);
  return header.includes(';base64')
    ? Buffer.from(data, 'base64')
    : Buffer.from(decodeURIComponent(data), 'utf8');
};
const dataUrlABuffer = (dataUrl = '') => {
  const texto = String(dataUrl || '');
  if (!texto.startsWith('data:')) return Buffer.from(texto, 'utf8');
  const coma = texto.indexOf(',');
  if (coma === -1) return Buffer.alloc(0);
  const header = texto.slice(0, coma).toLowerCase();
  const data = texto.slice(coma + 1);
  return header.includes(';base64')
    ? Buffer.from(data, 'base64')
    : Buffer.from(decodeURIComponent(data), 'utf8');
};

app.post('/api/zip-documentos', async (req, res) => {
  try {
    if (!pgPool) return res.status(503).json({ ok: false, error: 'DATABASE_URL no configurada.' });
    const personasReq = Array.isArray(req.body?.personas) ? req.body.personas : [];
    const ids = [...new Set(personasReq.map(p => String(p.id || '').trim()).filter(Boolean))];
    if (!ids.length) return res.status(400).json({ ok: false, error: 'No se enviaron solicitantes.' });

    const personasPorId = new Map(personasReq.map(p => [String(p.id), p]));
    const { rows } = await requirePg().query(
      `SELECT persona_id, nombre, carpeta, data_url, mime_type, r2_key, r2_bucket
       FROM archivos_solicitante
       WHERE persona_id = ANY($1::text[])
         AND nombre IS NOT NULL
         AND (data_url IS NOT NULL OR r2_key IS NOT NULL)
       ORDER BY persona_id, nombre`,
      [ids]
    );

    const zip = new JSZip();
    let agregados = 0;
    for (const row of rows) {
      const persona = personasPorId.get(String(row.persona_id)) || { id: row.persona_id };
      const folder = zip.folder(carpetaSeguraZip(persona));
      let buffer = Buffer.alloc(0);
      if (row.data_url) {
        buffer = bufferDesdeDataUrl(row.data_url);
      } else if (row.r2_key) {
        try {
          const r2 = await obtenerBufferR2(row.r2_key, row.r2_bucket);
          buffer = r2.buffer;
        } catch (e) {
          console.warn('[zip-documentos R2]', row.r2_key, e.message);
        }
      }
      if (!buffer.length) continue;
      folder.file(nombreSeguroZip(row.nombre, `documento_${agregados + 1}`), buffer);
      agregados++;
    }

    if (!agregados) {
      return res.status(404).json({ ok: false, error: 'No se encontraron documentos disponibles para el ZIP.' });
    }

    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    const fecha = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="Documentos_${ids.length}solicitantes_${fecha}.zip"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (e) {
    console.error('[zip-documentos]', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

async function autenticarAdministrador(conexion, usuario, clave, bloquearCuenta = false) {
  if (typeof usuario !== 'string' || !usuario.trim() || typeof clave !== 'string' || !clave) {
    const err = new Error('Ingrese el usuario y la clave de administrador.');
    err.status = 400;
    throw err;
  }
  const { rows: [admin] } = await conexion.query(
    `SELECT id, nombre FROM app_users
     WHERE lower(username) = lower(trim($1)) AND activo = true AND rol = 'admin'
       AND debe_cambiar_clave = false
       AND password_hash = encode(digest(password_salt || $2, 'sha256'), 'hex')
     ${bloquearCuenta ? 'FOR SHARE' : ''}`,
    [usuario, clave]
  );
  if (!admin) {
    const err = new Error('Usuario o clave de administrador incorrectos.');
    err.status = 403;
    throw err;
  }
  return admin;
}

const CARTA_RENUNCIA_ORIGINAL = 'Carta de renuncia.html';
const CARTA_RENUNCIA_FIRMADA = 'Carta de renuncia firmada.pdf';

async function datosCartaRenuncia({ p_persona_id: personaId, p_comite_id: comiteId, p_admin_key: clave, p_causal: causal }) {
  if (typeof personaId !== 'string' || !personaId.trim() ||
      typeof comiteId !== 'string' || !comiteId.trim()) {
    const err = new Error('Seleccione un solicitante y su comité.');
    err.status = 400;
    throw err;
  }
  validarAdmin(clave);
  const { rows: [datos] } = await requirePg().query(
    `SELECT p.id, p.nombre, p.rut, p.direccion, p.comuna, p.comite_id, p.comite, p.observaciones,
            c.id AS carta_comite_id, c.nombre AS carta_comite_nombre, c.programa_id,
            ARRAY(SELECT json_build_object('persona_id', s.persona_id, 'programa_id', s.programa_id,
                          'codigo_comite', s.codigo_comite, 'comite', s.comite)
                  FROM solicitudes s WHERE s.persona_id = p.id) AS solicitudes
     FROM personas p CROSS JOIN comites c WHERE p.id = $1 AND c.id = $2`,
    [personaId, comiteId]
  );
  const comiteCarta = datos && {
    id: datos.carta_comite_id, nombre: datos.carta_comite_nombre, programa_id: datos.programa_id,
  };
  if (!datos || (!personaPerteneceAComite(datos, comiteCarta, datos.solicitudes) && !personaEstuvoEnComite(datos, comiteCarta))) {
    const err = new Error('El comité no figura en la asignación actual ni en el historial de traslados del solicitante.');
    err.status = 409;
    throw err;
  }
  if (!comitesAnteriores(datos.observaciones).length && (typeof causal !== 'string' || !causal.trim() || causal.trim().length > 500)) {
    const err = new Error('Ingrese el motivo de la renuncia (máximo 500 caracteres).');
    err.status = 400;
    throw err;
  }
  if (!datos.nombre?.trim() || !validarRutServidor(datos.rut) || !datos.direccion?.trim() || !datos.carta_comite_nombre?.trim()) {
    const err = new Error('Para generar la carta, revise que estén registrados el nombre, el RUT válido, el domicilio y el nombre del comité.');
    err.status = 422;
    throw err;
  }
  const carta = {
    nombre: datos.nombre.trim(), rut: formatRut(datos.rut), direccion: datos.direccion.trim(),
    comuna: datos.comuna?.trim() || '', comite: datos.carta_comite_nombre.trim(),
    causal: !comitesAnteriores(datos.observaciones).length ? causal.trim() : '',
    fecha: new Intl.DateTimeFormat('es-CL', {
      dateStyle: 'long', timeZone: 'America/Santiago',
    }).format(new Date()),
  };
  const html = crearCartaRenuncia(carta, { logoMunicipal: LOGO_MUNI, logoVivienda: LOGO_VIVIENDA });
  const carpeta = CARPETA_CARTAS_RENUNCIA + comiteId;
  const id = archivoRegistroId(personaId, carpeta, CARTA_RENUNCIA_ORIGINAL);
  const dataUrl = 'data:text/html;base64,' + Buffer.from(html, 'utf8').toString('base64');
  const conexion = requirePg();
  await conexion.query(
    `INSERT INTO archivos_solicitante (id, persona_id, carpeta, nombre, data_url, mime_type)
     VALUES ($1, $2, $3, $4, $5, 'text/html') ON CONFLICT (id) DO NOTHING`,
    [id, personaId, carpeta, CARTA_RENUNCIA_ORIGINAL, dataUrl]
  );
  const { rows: [guardada] } = await conexion.query(
    'SELECT data_url FROM archivos_solicitante WHERE id = $1 AND persona_id = $2 AND carpeta = $3',
    [id, personaId, carpeta]
  );
  if (!guardada?.data_url) throw new Error('No se pudo abrir la carta guardada.');
  return { html: dataUrlABuffer(guardada.data_url).toString('utf8') };
}

app.get('/api/cartas-renuncia/:personaId', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { rows } = await requirePg().query(
      `SELECT substring(a.carpeta FROM length($2::text) + 1) AS comite_id, c.nombre AS comite,
              EXISTS (SELECT 1 FROM archivos_solicitante f WHERE f.persona_id = a.persona_id
                AND f.carpeta = a.carpeta AND f.nombre = $4 AND f.data_url IS NOT NULL) AS firmada
       FROM archivos_solicitante a LEFT JOIN comites c ON a.carpeta = $2 || c.id
       WHERE a.persona_id = $1 AND starts_with(a.carpeta, $2) AND a.nombre = $3
         AND a.data_url IS NOT NULL
       ORDER BY c.nombre, a.carpeta`,
      [req.params.personaId, CARPETA_CARTAS_RENUNCIA, CARTA_RENUNCIA_ORIGINAL, CARTA_RENUNCIA_FIRMADA]
    );
    res.json({ ok: true, data: rows });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

app.get('/api/cartas-renuncia/:personaId/:comiteId/:version', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { personaId, comiteId, version } = req.params;
  if (!['original', 'firmada'].includes(version)) return res.sendStatus(404);
  const original = version === 'original';
  const nombre = original ? CARTA_RENUNCIA_ORIGINAL : CARTA_RENUNCIA_FIRMADA;
  try {
    const { rows: [archivo] } = await requirePg().query(
      'SELECT data_url FROM archivos_solicitante WHERE persona_id = $1 AND carpeta = $2 AND nombre = $3',
      [personaId, CARPETA_CARTAS_RENUNCIA + comiteId, nombre]
    );
    if (!archivo?.data_url) return res.sendStatus(404);
    if (original) res.setHeader('Content-Security-Policy', "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'");
    res.setHeader('Content-Disposition', `inline; filename="${nombre}"`);
    res.type(original ? 'html' : 'pdf').send(dataUrlABuffer(archivo.data_url));
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

app.post('/api/cartas-renuncia/:personaId/:comiteId/firmada', async (req, res) => {
  const { personaId, comiteId } = req.params;
  const { data_url: dataUrl } = req.body || {};
  const maxBytes = 15 * 1024 * 1024;
  if (typeof dataUrl !== 'string' || dataUrl.length > Math.ceil(maxBytes / 3) * 4 + 64 ||
      !dataUrl.startsWith('data:application/pdf;base64,')) {
    return res.status(400).json({ ok: false, error: 'Adjunte la carta firmada en PDF, de hasta 15 MB.' });
  }
  const documento = dataUrlABuffer(dataUrl);
  if (documento.length > maxBytes || documento.subarray(0, 5).toString('ascii') !== '%PDF-') {
    return res.status(400).json({ ok: false, error: 'El archivo adjunto no es un PDF válido de hasta 15 MB.' });
  }
  const carpeta = CARPETA_CARTAS_RENUNCIA + comiteId;
  try {
    const { rowCount } = await requirePg().query(
      `INSERT INTO archivos_solicitante (id, persona_id, carpeta, nombre, data_url, mime_type)
       SELECT $1, a.persona_id, a.carpeta, $4, $5, 'application/pdf'
       FROM archivos_solicitante a WHERE a.persona_id = $2 AND a.carpeta = $3 AND a.nombre = $6
         AND a.data_url IS NOT NULL
       ON CONFLICT (id) DO NOTHING`,
      [archivoRegistroId(personaId, carpeta, CARTA_RENUNCIA_FIRMADA), personaId, carpeta,
        CARTA_RENUNCIA_FIRMADA, dataUrl, CARTA_RENUNCIA_ORIGINAL]
    );
    if (!rowCount) {
      return res.status(409).json({ ok: false, error: 'La carta no está activa o ya se recibió su versión firmada.' });
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

async function eliminarComiteAdmin({ p_comite_id: id, p_username: usuario, p_password: clave }) {
  if (typeof id !== 'string' || !id.trim()) {
    const err = new Error('Seleccione el comité que desea eliminar.');
    err.status = 400;
    throw err;
  }

  const cliente = await requirePg().connect();
  try {
    await cliente.query('BEGIN');
    await cliente.query("SET LOCAL lock_timeout = '5s'");
    const admin = await autenticarAdministrador(cliente, usuario, clave, true);
    // Mantener estable la membresía hasta confirmar la eliminación.
    await cliente.query('LOCK TABLE personas, solicitudes IN SHARE MODE');
    const { rows: [comite] } = await cliente.query('SELECT * FROM comites WHERE id = $1 FOR UPDATE', [id]);
    if (!comite) {
      const err = new Error('El comité ya no está registrado.');
      err.status = 404;
      throw err;
    }
    const { rows: personas } = await cliente.query('SELECT id, comite_id, comite, observaciones FROM personas');
    const { rows: solicitudes } = await cliente.query('SELECT persona_id, programa_id, codigo_comite, comite FROM solicitudes');
    if (personas.some(persona => personaPerteneceAComite(persona, comite, solicitudes))) {
      const err = new Error('No se puede eliminar un comité con solicitantes activos.');
      err.status = 409;
      throw err;
    }
    await cliente.query('DELETE FROM comites WHERE id = $1', [id]);
    await cliente.query(
      `INSERT INTO audit_log (user_id, usuario, accion, entidad, entidad_id, detalle)
       VALUES ($1, $2, 'eliminar_comite', 'comites', $3, $4::jsonb)`,
      [admin.id, admin.nombre, id, JSON.stringify({ comite: comite.nombre })]
    );
    await cliente.query('COMMIT');
    cacheBootstrap = null;
    return { id };
  } catch (error) {
    await cliente.query('ROLLBACK');
    throw error;
  } finally {
    cliente.release();
  }
}

app.post('/api/rpc/:fn', async (req, res) => {
  try {
    const fn = req.params.fn;
    const body = req.body || {};
    if (fn === 'datos_carta_renuncia') {
      res.setHeader('Cache-Control', 'no-store');
      const data = await datosCartaRenuncia(body);
      return res.json({ ok: true, data });
    }
    if (fn === 'eliminar_comite_admin') {
      const data = await eliminarComiteAdmin(body);
      return res.json({ ok: true, data });
    }
    if (fn === 'login_app_user') {
      const { rows } = await requirePg().query(
        `SELECT id, nombre, username, rol, debe_cambiar_clave
         FROM app_users
         WHERE lower(username) = lower(trim($1))
           AND activo = true
           AND password_hash = encode(digest(password_salt || $2, 'sha256'), 'hex')`,
        [body.p_username, body.p_password]
      );
      return res.json({ ok: true, data: rows });
    }
    if (fn === 'cambiar_clave_app_user') {
      if (String(body.p_nueva || '').length < 8) return res.json({ ok: true, data: false });
      const actual = await requirePg().query(
        `SELECT id FROM app_users
         WHERE id = $1 AND activo = true
           AND password_hash = encode(digest(password_salt || $2, 'sha256'), 'hex')`,
        [body.p_user_id, body.p_actual]
      );
      if (!actual.rows.length) return res.json({ ok: true, data: false });
      const salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
      await requirePg().query(
        `UPDATE app_users
         SET password_salt = $1,
             password_hash = encode(digest($1 || $2, 'sha256'), 'hex'),
             debe_cambiar_clave = false,
             actualizado = now()
         WHERE id = $3`,
        [salt, body.p_nueva, body.p_user_id]
      );
      return res.json({ ok: true, data: true });
    }
    if (fn === 'registrar_auditoria') {
      try {
        const uid = String(body.p_user_id || '');
        const esUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uid);
        const detalle = body.p_detalle || {};
        await requirePg().query(
          `INSERT INTO audit_log(user_id, usuario, accion, entidad, entidad_id, detalle)
           SELECT u.id, u.nombre, $3, $4, $5, COALESCE($6::jsonb, '{}'::jsonb)
           FROM app_users u
           WHERE u.activo = true
             AND (
               ($1::boolean = true AND u.id = $2::uuid)
               OR lower(u.username) = lower(trim(COALESCE($7, '')))
               OR lower(u.nombre) = lower(trim(COALESCE($8, '')))
             )
           ORDER BY CASE WHEN $1::boolean = true AND u.id = $2::uuid THEN 0 ELSE 1 END
           LIMIT 1`,
          [
            esUuid,
            esUuid ? uid : null,
            body.p_accion,
            body.p_entidad,
            body.p_entidad_id,
            JSON.stringify(detalle),
            detalle.usuario || detalle.username || '',
            detalle.nombre_usuario || detalle.nombre || '',
          ]
        );
      } catch(e) { console.warn('[auditoria]', e.message); }
      return res.json({ ok: true, data: null });
    }
    if (fn === 'admin_listar_app_users') {
      validarAdmin(body.p_admin_key);
      const { rows } = await requirePg().query(
        `SELECT id, nombre, username, rol, activo, debe_cambiar_clave, creado, actualizado
         FROM app_users ORDER BY nombre`
      );
      return res.json({ ok: true, data: rows });
    }
    if (fn === 'admin_crear_app_user') {
      validarAdmin(body.p_admin_key);
      const nombre = String(body.p_nombre || '').trim();
      const username = String(body.p_username || '').trim().toLowerCase();
      const password = String(body.p_password || '');
      const rol = String(body.p_rol || 'usuario') === 'admin' ? 'admin' : 'usuario';
      if (!nombre || !username || !password) {
        return res.status(400).json({ ok: false, error: 'Faltan datos para crear el usuario.' });
      }
      const salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
      const { rows } = await requirePg().query(
        `INSERT INTO app_users(nombre, username, rol, activo, debe_cambiar_clave, password_salt, password_hash, creado, actualizado)
         VALUES ($1, $2, $3, true, true, $4, encode(digest($4 || $5, 'sha256'), 'hex'), now(), now())
         ON CONFLICT (username) DO UPDATE SET
           nombre = EXCLUDED.nombre,
           rol = EXCLUDED.rol,
           activo = true,
           debe_cambiar_clave = true,
           password_salt = EXCLUDED.password_salt,
           password_hash = EXCLUDED.password_hash,
           actualizado = now()
         RETURNING id, nombre, username, rol, activo, debe_cambiar_clave, creado, actualizado`,
        [nombre, username, rol, salt, password]
      );
      return res.json({ ok: true, data: rows });
    }
    if (fn === 'admin_estado_app_user') {
      validarAdmin(body.p_admin_key);
      const { rows } = await requirePg().query(
        `UPDATE app_users SET activo = $1, actualizado = now()
         WHERE id = $2
         RETURNING id, nombre, username, rol, activo, debe_cambiar_clave, creado, actualizado`,
        [Boolean(body.p_activo), body.p_user_id]
      );
      return res.json({ ok: true, data: rows });
    }
    if (fn === 'admin_eliminar_app_user') {
      validarAdmin(body.p_admin_key);
      const { rows } = await requirePg().query(
        `DELETE FROM app_users
         WHERE id = $1
         RETURNING id, nombre, username, rol, activo, debe_cambiar_clave, creado, actualizado`,
        [body.p_user_id]
      );
      return res.json({ ok: true, data: rows });
    }
    return res.status(404).json({ ok: false, error: 'RPC no implementada en backend.' });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

// API DATOS
app.get('/datos/:clave', (req, res) => {
  try {
    const row = db.prepare('SELECT valor FROM datos WHERE clave = ?').get(req.params.clave);
    res.json(row ? JSON.parse(row.valor) : null);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/datos/:clave', (req, res) => {
  try {
    db.prepare('INSERT OR REPLACE INTO datos (clave, valor, actualizado) VALUES (?, ?, CURRENT_TIMESTAMP)').run(req.params.clave, JSON.stringify(req.body));
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// API ACTIVIDADES
app.get('/actividades/:personaId', (req, res) => {
  try {
    const rows = db.prepare('SELECT * FROM actividades WHERE personaId = ? ORDER BY creado DESC').all(req.params.personaId);
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/actividades/:personaId', (req, res) => {
  try {
    const actividades = req.body;
    db.prepare('DELETE FROM actividades WHERE personaId = ?').run(req.params.personaId);
    const insert = db.prepare('INSERT INTO actividades (id, personaId, fecha, detalle, solicitud) VALUES (?, ?, ?, ?, ?)');
    for (const a of actividades) {
      insert.run(a.id, req.params.personaId, a.fecha, a.detalle, a.solicitud);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// API ARCHIVOS — soporta rutas anidadas (programa/comite/rut)
// Helper para obtener el parámetro wildcard en Express 5 (params.path) o Express 4 (params[0])
function getWildcard(req) {
  const raw = req.params.path || req.params[0] || '';
  return Array.isArray(raw)
    ? raw.map(part => decodeURIComponent(String(part || ''))).join('/')
    : decodeURIComponent(String(raw || ''));
}

function safeDocsPath(...parts) {
  const target = path.resolve(docsDir, ...parts);
  const root = path.resolve(docsDir);
  if (target !== root && !target.startsWith(root + path.sep)) {
    const err = new Error('Ruta fuera de documentos bloqueada.');
    err.status = 400;
    throw err;
  }
  return target;
}

function archivarArchivoLocal(filePath, carpetaRel, archivo) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const carpetaPapelera = safeDocsPath('_papelera_serviu', stamp, carpetaRel);
  fs.mkdirSync(carpetaPapelera, { recursive: true });
  const destino = path.join(carpetaPapelera, path.basename(archivo));
  fs.renameSync(filePath, destino);
  return destino;
}

function normalizarArchivoLocal(value = '') {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const archivoRegistroId = (personaId = '', carpeta = '', nombre = '') =>
  [personaId, carpeta, nombre].map(v => String(v || '').trim()).join('__');

function buscarArchivoLocal(carpetaRel, archivo) {
  const directo = safeDocsPath(carpetaRel, archivo);
  if (fs.existsSync(directo) && fs.statSync(directo).isFile()) return directo;
  const objetivo = normalizarArchivoLocal(path.basename(archivo));
  const carpetaBase = safeDocsPath(carpetaRel);
  const candidatos = [];
  const recorrer = (dir) => {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) recorrer(full);
      if (item.isFile() && normalizarArchivoLocal(item.name) === objetivo) candidatos.push(full);
    }
  };
  recorrer(carpetaBase);
  return candidatos[0] || null;
}

// Usar memoria para archivos — Render no tiene disco persistente
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

app.get('/api/r2/status', async (req, res) => {
  const cfg = r2Config();
  const configurado = r2Disponible();
  const base = {
    ok: configurado,
    enabled: cfg.enabled,
    bucket: cfg.bucket || null,
    endpoint: cfg.endpoint || null,
    accessKeyId: cfg.accessKeyId ? 'configurado' : 'faltante',
    secretAccessKey: cfg.secretAccessKey ? 'configurado' : 'faltante',
  };
  if (!configurado) return res.status(503).json({ ...base, error: 'Faltan variables R2.' });
  try {
    await r2Client().send(new HeadBucketCommand({ Bucket: cfg.bucket }));
    res.json({ ...base, conexion: 'ok' });
  } catch (e) {
    res.status(502).json({ ...base, ok: false, conexion: 'error', error: e.message });
  }
});

app.get('/api/r2/list', async (req, res) => {
  try {
    const cfg = r2Config();
    const prefix = limpiarR2Prefix(req.query?.prefix || '');
    const { Contents = [] } = await r2Client().send(new ListObjectsV2Command({
      Bucket: cfg.bucket,
      Prefix: prefix ? `${prefix}/` : '',
      MaxKeys: 100,
    }));
    res.json({
      ok: true,
      bucket: cfg.bucket,
      prefix,
      archivos: Contents
        .filter(item => item.Key && !item.Key.endsWith('/'))
        .map(item => ({
          key: item.Key,
          nombre: path.posix.basename(item.Key),
          size: item.Size || 0,
          modified: item.LastModified || null,
          fuente: 'Cloudflare R2',
        })),
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.post('/api/r2/test-upload/{*path}', upload.single('archivo'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: 'No se recibio archivo.' });
    const cfg = r2Config();
    const carpetaRel = limpiarR2Prefix(getWildcard(req));
    const nombre = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const key = r2ObjectKey(carpetaRel || 'pruebas', nombre);
    const mimeType = req.file.mimetype || 'application/octet-stream';
    await r2Client().send(new PutObjectCommand({
      Bucket: cfg.bucket,
      Key: key,
      Body: req.file.buffer,
      ContentType: mimeType,
    }));
    res.json({
      ok: true,
      fuente: 'Cloudflare R2',
      bucket: cfg.bucket,
      key,
      nombre,
      size: req.file.size,
      mime_type: mimeType,
      mensaje: 'Archivo de prueba subido a R2. No se modificaron documentos existentes.',
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.get('/api/r2/archivo/{*path}', async (req, res) => {
  try {
    const cfg = r2Config();
    const key = limpiarR2Prefix(getWildcard(req));
    if (!key) return res.status(400).json({ ok: false, error: 'Ruta R2 invalida.' });
    const bucketSolicitado = String(req.query?.bucket || '').trim();
    const bucketsPermitidos = new Set([cfg.bucket, R2_BUCKET_DEFINITIVO].filter(Boolean));
    if (bucketSolicitado && !bucketsPermitidos.has(bucketSolicitado)) {
      return res.status(400).json({ ok: false, error: 'Bucket R2 no permitido.' });
    }
    const bucket = bucketSolicitado || cfg.bucket;
    try {
      await servirObjetoR2(req, res, { bucket, key, nombre: path.posix.basename(key) });
    } catch (error) {
      if (bucketSolicitado || bucket === R2_BUCKET_DEFINITIVO) throw error;
      await servirObjetoR2(req, res, { bucket: R2_BUCKET_DEFINITIVO, key, nombre: path.posix.basename(key) });
    }
  } catch (e) {
    if (res.headersSent) return res.end();
    if (e?.$metadata?.httpStatusCode === 416 || e?.name === 'InvalidRange') {
      return res.status(416).json({ ok: false, error: 'Rango de archivo invalido.' });
    }
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.post('/api/r2/copiar-comite-csp-urbano-no-califican', async (req, res) => {
  try {
    validarAdmin(req.body?.admin_key);
    await ensureRuntimeSchema();
    if (!r2Disponible()) return res.status(503).json({ ok: false, error: 'Cloudflare R2 no esta configurado.' });
    const cfg = r2Config();
    const norm = (v) => textoRegla(v).replace(/\s+/g, ' ');
    const esProgramaUrbano = (s = {}) => {
      const texto = norm(`${s.programa_id || ''}`);
      return texto.includes('URBANO') || texto.includes('CSP_URBANO') || texto.includes('SITIO PROPIO URBANO');
    };
    const esComiteNoCalifica = (s = {}) => {
      const texto = norm(`${s.comite || ''} ${s.codigo_comite || ''} ${s.tipo_comite || ''}`);
      return texto.includes('MQINE8DW29WD8AVCU53') ||
        texto.includes('SOLICITANTES NO CALIFICAN URBANO') ||
        texto.includes('SOLICITANTES NO CALIFUCAN URBANO') ||
        ((texto.includes('NO CALIFICA') || texto.includes('NO CALIFICAN') || texto.includes('NO CALIFUCAN')) && texto.includes('URBANO'));
    };

    const { rows: solicitudesRows } = await requirePg().query(
      `SELECT id, persona_id, persona_nombre, programa_id, comite, codigo_comite, tipo_comite
       FROM solicitudes
       WHERE persona_id IS NOT NULL`
    );
    const solicitudesPiloto = solicitudesRows.filter(s => esProgramaUrbano(s) && esComiteNoCalifica(s));
    const personaIds = [...new Set(solicitudesPiloto.map(s => String(s.persona_id || '').trim()).filter(Boolean))];
    if (!personaIds.length) {
      return res.status(404).json({
        ok: false,
        error: 'No se encontraron solicitantes en Construccion Sitio Propio Urbano / SOLICITANTES NO CALIFICAN URBANO.',
      });
    }

    const { rows: personasRows } = await requirePg().query(
      `SELECT id, nombre, rut, telefono, direccion, comite FROM personas WHERE id = ANY($1::text[])`,
      [personaIds]
    );
    const personasPorId = new Map(personasRows.map(p => [String(p.id), p]));
    const { rows: archivosRows } = await requirePg().query(
      `SELECT id, persona_id, nombre, carpeta, data_url, mime_type, r2_key
       FROM archivos_solicitante
       WHERE persona_id = ANY($1::text[])
         AND nombre IS NOT NULL
         AND data_url IS NOT NULL
       ORDER BY persona_id, nombre`,
      [personaIds]
    );

    const subidos = [];
    const omitidos = [];
    const errores = [];
    for (const row of archivosRows) {
      try {
        const persona = personasPorId.get(String(row.persona_id)) || { id: row.persona_id };
        const rutSegmento = r2FolderSegment(persona.rut || persona.id, String(persona.id || 'solicitante'));
        const nombreSegmento = r2FolderSegment(persona.nombre || persona.persona_nombre, 'solicitante');
        const carpetaDestino = `piloto/csp_urbano/solicitantes_no_califican_urbano/${rutSegmento}_${nombreSegmento}`;
        const key = r2ObjectKey(carpetaDestino, row.nombre);
        if (row.r2_key === key) {
          omitidos.push({ persona_id: row.persona_id, nombre: row.nombre, key, motivo: 'ya_estaba_en_r2' });
          continue;
        }
        const buffer = dataUrlABuffer(row.data_url);
        if (!buffer.length) {
          omitidos.push({ persona_id: row.persona_id, nombre: row.nombre, motivo: 'sin_contenido' });
          continue;
        }
        const mimeType = row.mime_type || r2MimeFromName(row.nombre);
        await r2Client().send(new PutObjectCommand({
          Bucket: cfg.bucket,
          Key: key,
          Body: buffer,
          ContentType: mimeType,
        }));
        await requirePg().query(
          `UPDATE archivos_solicitante
           SET r2_key=$1, r2_bucket=$2, storage_fuente=$3
           WHERE id=$4`,
          [key, cfg.bucket, 'Cloudflare R2 + Render PostgreSQL', row.id]
        );
        subidos.push({
          persona_id: row.persona_id,
          solicitante: persona.nombre || '',
          nombre: row.nombre,
          key,
          fuente: 'Cloudflare R2 + Render PostgreSQL',
        });
      } catch (e) {
        errores.push({ persona_id: row.persona_id, nombre: row.nombre, error: e.message });
      }
    }

    res.json({
      ok: errores.length === 0,
      bucket: cfg.bucket,
      comite: 'SOLICITANTES NO CALIFICAN URBANO',
      programa: 'Construccion Sitio Propio Urbano',
      solicitantes_encontrados: personaIds.length,
      documentos_subidos: subidos.length,
      documentos_omitidos: omitidos.length,
      errores,
      subidos,
      omitidos,
      mensaje: 'Copia piloto terminada. No se borro ni reemplazo ningun documento existente.',
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.post('/api/r2/copiar-comite-csp-urbano-pioneros', async (req, res) => {
  try {
    validarAdmin(req.body?.admin_key);
    await ensureRuntimeSchema();
    if (!r2Disponible()) return res.status(503).json({ ok: false, error: 'Cloudflare R2 no esta configurado.' });
    const cfg = r2Config();
    const norm = (v) => textoRegla(v).replace(/\s+/g, ' ');
    const esProgramaUrbano = (s = {}) => {
      const texto = norm(`${s.programa_id || ''}`);
      return texto.includes('URBANO') || texto.includes('CSP_URBANO') || texto.includes('SITIO PROPIO URBANO');
    };
    const esComitePioneros = (s = {}) => {
      const codigo = String(s.codigo_comite || '').trim();
      const texto = norm(`${s.comite || ''} ${s.codigo_comite || ''} ${s.tipo_comite || ''}`);
      return ['gr1U', 'comite_6'].includes(codigo) ||
        texto.includes('PIONEROS DE LAUTARO') ||
        (texto.includes('PIONEROS') && texto.includes('URBANO'));
    };

    const { rows: solicitudesRows } = await requirePg().query(
      `SELECT id, persona_id, persona_nombre, programa_id, comite, codigo_comite, tipo_comite
       FROM solicitudes
       WHERE persona_id IS NOT NULL`
    );
    const solicitudesComite = solicitudesRows.filter(s => esProgramaUrbano(s) && esComitePioneros(s));
    const personaIds = [...new Set(solicitudesComite.map(s => String(s.persona_id || '').trim()).filter(Boolean))];
    if (!personaIds.length) {
      return res.status(404).json({
        ok: false,
        error: 'No se encontraron solicitantes en Construccion Sitio Propio Urbano / Comite Pioneros.',
      });
    }

    const { rows: personasRows } = await requirePg().query(
      `SELECT id, nombre, rut, telefono, direccion, comite FROM personas WHERE id = ANY($1::text[])`,
      [personaIds]
    );
    const personasPorId = new Map(personasRows.map(p => [String(p.id), p]));
    const { rows: archivosRows } = await requirePg().query(
      `SELECT id, persona_id, nombre, carpeta, data_url, mime_type, r2_key
       FROM archivos_solicitante
       WHERE persona_id = ANY($1::text[])
         AND nombre IS NOT NULL
         AND data_url IS NOT NULL
       ORDER BY persona_id, nombre`,
      [personaIds]
    );

    const subidos = [];
    const omitidos = [];
    const errores = [];
    const keysProcesadas = new Set();
    for (const row of archivosRows) {
      try {
        const persona = personasPorId.get(String(row.persona_id)) || { id: row.persona_id };
        const rutSegmento = r2FolderSegment(persona.rut || persona.id, String(persona.id || 'solicitante'));
        const nombreSegmento = r2FolderSegment(persona.nombre || persona.persona_nombre, 'solicitante');
        const carpetaDestino = `csp_urbano/comite_pioneros/${rutSegmento}_${nombreSegmento}`;
        const key = r2ObjectKey(carpetaDestino, row.nombre);
        if (row.r2_key === key) {
          omitidos.push({ persona_id: row.persona_id, nombre: row.nombre, key, motivo: 'ya_estaba_en_r2' });
          continue;
        }
        const buffer = dataUrlABuffer(row.data_url);
        if (!buffer.length) {
          omitidos.push({ persona_id: row.persona_id, nombre: row.nombre, motivo: 'sin_contenido' });
          continue;
        }
        const mimeType = row.mime_type || r2MimeFromName(row.nombre);
        if (!keysProcesadas.has(key)) {
          await r2Client().send(new PutObjectCommand({
            Bucket: cfg.bucket,
            Key: key,
            Body: buffer,
            ContentType: mimeType,
          }));
          keysProcesadas.add(key);
          subidos.push({
            persona_id: row.persona_id,
            solicitante: persona.nombre || '',
            nombre: row.nombre,
            key,
            fuente: 'Cloudflare R2 + Render PostgreSQL',
          });
        } else {
          omitidos.push({ persona_id: row.persona_id, nombre: row.nombre, key, motivo: 'duplicado_mismo_archivo' });
        }
        await requirePg().query(
          `UPDATE archivos_solicitante
           SET r2_key=$1, r2_bucket=$2, storage_fuente=$3
           WHERE id=$4`,
          [key, cfg.bucket, 'Cloudflare R2 + Render PostgreSQL', row.id]
        );
      } catch (e) {
        errores.push({ persona_id: row.persona_id, nombre: row.nombre, error: e.message });
      }
    }

    res.json({
      ok: errores.length === 0,
      bucket: cfg.bucket,
      comite: 'COMITE DE VIVIENDA URBANO PIONEROS DE LAUTARO',
      programa: 'Construccion Sitio Propio Urbano',
      solicitantes_encontrados: personaIds.length,
      documentos_con_data_url: archivosRows.length,
      documentos_subidos: subidos.length,
      documentos_omitidos: omitidos.length,
      errores,
      subidos,
      omitidos,
      mensaje: 'Copia real del comite Pioneros terminada. No se borro ni reemplazo ningun documento existente.',
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.post('/api/r2/copiar-comite-desmarque-vivienda', async (req, res) => {
  try {
    validarAdmin(req.body?.admin_key);
    await ensureRuntimeSchema();
    if (!r2Disponible()) return res.status(503).json({ ok: false, error: 'Cloudflare R2 no esta configurado.' });
    const cfg = r2Config();
    const lote = Math.max(1, Math.min(Number(req.body?.limit || 80), 150));
    const destinoPrefix = 'habitabilidad/desmarque_vivienda';

    const { rows: solicitudesRows } = await requirePg().query(
      `SELECT id, persona_id, persona_nombre, programa_id, comite, codigo_comite, tipo_comite
       FROM solicitudes
       WHERE persona_id IS NOT NULL
         AND programa_id=$1
         AND (codigo_comite=$2 OR upper(coalesce(comite,'')) LIKE '%DESMARQUE%')`,
      [PROGRAMA_DESMARQUE, COMITE_DESMARQUE]
    );
    const personaIds = [...new Set(solicitudesRows.map(s => String(s.persona_id || '').trim()).filter(Boolean))];
    if (!personaIds.length) {
      return res.status(404).json({
        ok: false,
        error: 'No se encontraron solicitantes en Habitabilidad / Desmarque de Vivienda.',
      });
    }

    const { rows: personasRows } = await requirePg().query(
      `SELECT id, nombre, rut, telefono, direccion, comite FROM personas WHERE id = ANY($1::text[])`,
      [personaIds]
    );
    const personasPorId = new Map(personasRows.map(p => [String(p.id), p]));

    const filtroPendiente = `
      persona_id = ANY($1::text[])
      AND nombre IS NOT NULL
      AND data_url IS NOT NULL
      AND lower(coalesce(carpeta,'')) LIKE '%desmarque%'
      AND (r2_key IS NULL OR r2_key NOT LIKE $2)
    `;
    const likeDestino = `${destinoPrefix}/%`;
    const { rows: countRows } = await requirePg().query(
      `SELECT count(*)::int AS total FROM archivos_solicitante WHERE ${filtroPendiente}`,
      [personaIds, likeDestino]
    );
    const pendientesAntes = Number(countRows[0]?.total || 0);
    const { rows: archivosRows } = await requirePg().query(
      `SELECT id, persona_id, nombre, carpeta, data_url, mime_type, r2_key
       FROM archivos_solicitante
       WHERE ${filtroPendiente}
       ORDER BY persona_id, nombre, id
       LIMIT $3`,
      [personaIds, likeDestino, lote]
    );

    const subidos = [];
    const omitidos = [];
    const errores = [];
    const keysProcesadas = new Set();
    for (const row of archivosRows) {
      try {
        const persona = personasPorId.get(String(row.persona_id)) || { id: row.persona_id };
        const rutSegmento = r2FolderSegment(persona.rut || persona.id, String(persona.id || 'solicitante'));
        const nombreSegmento = r2FolderSegment(persona.nombre || persona.persona_nombre, 'solicitante');
        const carpetaDestino = `${destinoPrefix}/${rutSegmento}_${nombreSegmento}`;
        const key = r2ObjectKey(carpetaDestino, row.nombre);
        const buffer = dataUrlABuffer(row.data_url);
        if (!buffer.length) {
          omitidos.push({ persona_id: row.persona_id, nombre: row.nombre, motivo: 'sin_contenido' });
          continue;
        }
        const mimeType = row.mime_type || r2MimeFromName(row.nombre);
        if (!keysProcesadas.has(key)) {
          await r2Client().send(new PutObjectCommand({
            Bucket: cfg.bucket,
            Key: key,
            Body: buffer,
            ContentType: mimeType,
          }));
          keysProcesadas.add(key);
          subidos.push({
            persona_id: row.persona_id,
            solicitante: persona.nombre || '',
            nombre: row.nombre,
            key,
            fuente: 'Cloudflare R2 + Render PostgreSQL',
          });
        } else {
          omitidos.push({ persona_id: row.persona_id, nombre: row.nombre, key, motivo: 'duplicado_mismo_archivo' });
        }
        await requirePg().query(
          `UPDATE archivos_solicitante
           SET r2_key=$1, r2_bucket=$2, storage_fuente=$3
           WHERE id=$4`,
          [key, cfg.bucket, 'Cloudflare R2 + Render PostgreSQL', row.id]
        );
      } catch (e) {
        errores.push({ persona_id: row.persona_id, nombre: row.nombre, error: e.message });
      }
    }

    const pendientesDespues = Math.max(0, pendientesAntes - archivosRows.length);
    res.json({
      ok: errores.length === 0,
      bucket: cfg.bucket,
      comite: NOMBRE_COMITE_DESMARQUE,
      programa: 'Habitabilidad de Vivienda (DESMARQUE DE VIVIENDA)',
      solicitantes_encontrados: personaIds.length,
      lote,
      pendientes_antes: pendientesAntes,
      procesados_este_lote: archivosRows.length,
      pendientes_estimados: pendientesDespues,
      documentos_subidos: subidos.length,
      documentos_omitidos: omitidos.length,
      errores,
      subidos,
      omitidos,
      mensaje: 'Copia por lote de Desmarque terminada. No se borro ni reemplazo ningun documento existente.',
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

const R2_BUCKET_DEFINITIVO = 'documentosentidadpatrocinantemunilautaro';

const headObjetoR2 = async (bucket, key) => {
  if (!bucket || !key) return { existe: false };
  try {
    const out = await r2Client().send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return {
      existe: true,
      size: Number(out.ContentLength || 0),
      mime_type: out.ContentType || '',
      modified: out.LastModified || null,
    };
  } catch (error) {
    const codigo = String(error?.name || error?.Code || error?.$metadata?.httpStatusCode || '');
    if (codigo === 'NotFound' || codigo === 'NoSuchKey' || codigo === '404') return { existe: false };
    throw error;
  }
};

const archivoLocalHistorico = row => {
  const candidatos = [
    row.carpeta && row.nombre ? path.join(safeDocsPath(row.carpeta), row.nombre) : '',
    row.storage_path ? safeDocsPath(row.storage_path) : '',
  ].filter(Boolean);
  for (const candidato of candidatos) {
    try {
      if (fs.existsSync(candidato) && fs.statSync(candidato).isFile()) {
        return { buffer: fs.readFileSync(candidato), fuente: 'Carpeta local historica' };
      }
    } catch {}
  }
  return null;
};

const destinoR2FilaHistorica = async row => {
  const destino = await resolverDestinoR2Documento({
    personaId: row.persona_id,
    carpeta: row.carpeta || '',
  });
  return {
    ...destino,
    key: r2ObjectKey(destino.prefix, row.nombre),
  };
};

const recuperarBufferFilaHistorica = async row => {
  const contenido = await requirePg().query(
    'SELECT data_url FROM archivos_solicitante WHERE id=$1 LIMIT 1',
    [row.id]
  );
  const dataUrl = contenido.rows[0]?.data_url;
  if (dataUrl && String(dataUrl).length > 20) {
    return { buffer: dataUrlABuffer(dataUrl), fuente: 'Render PostgreSQL' };
  }

  const local = archivoLocalHistorico(row);
  if (local?.buffer?.length) return local;

  if (row.storage_path) {
    try {
      const bucket = row.storage_bucket || 'documentos-solicitantes';
      const { data, error } = await supabaseServer.storage.from(bucket).download(row.storage_path);
      if (!error && data) {
        const buffer = Buffer.from(await data.arrayBuffer());
        if (buffer.length) return { buffer, fuente: 'Supabase Storage historico' };
      }
    } catch (error) {
      console.warn('[auditoria R2 Supabase]', row.id, error.message);
    }
  }
  return null;
};

app.post('/api/r2/auditar-documentos-lote', async (req, res) => {
  try {
    validarAdmin(req.body?.admin_key);
    await ensureRuntimeSchema();
    if (!r2Disponible()) return res.status(503).json({ ok: false, error: 'Cloudflare R2 no esta configurado.' });
    const ejecutar = req.body?.ejecutar === true;
    const offset = Math.max(0, Number(req.body?.offset || 0));
    const limit = Math.max(1, Math.min(Number(req.body?.limit || 25), 50));
    const total = Number((await requirePg().query('SELECT count(*) total FROM archivos_solicitante')).rows[0]?.total || 0);
    const { rows } = await requirePg().query(
      `SELECT id,persona_id,nombre,carpeta,storage_bucket,storage_path,mime_type,tamano_bytes,
              r2_key,r2_bucket,storage_fuente,
              (data_url IS NOT NULL AND length(data_url)>20) tiene_data_url
       FROM archivos_solicitante
       ORDER BY id LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const resultados = [];
    for (const row of rows) {
      try {
        const actual = row.r2_key ? await headObjetoR2(row.r2_bucket || R2_BUCKET_DEFINITIVO, row.r2_key) : { existe: false };
        if (actual.existe && row.r2_bucket === R2_BUCKET_DEFINITIVO) {
          resultados.push({ id: row.id, estado: 'r2_ok', key: row.r2_key, size: actual.size });
          continue;
        }

        const duplicado = await requirePg().query(
          `SELECT id,r2_key,r2_bucket FROM archivos_solicitante
           WHERE persona_id=$1 AND lower(trim(nombre))=lower(trim($2))
             AND r2_key IS NOT NULL AND id<>$3
           ORDER BY (r2_bucket=$4) DESC LIMIT 5`,
          [row.persona_id, row.nombre, row.id, R2_BUCKET_DEFINITIVO]
        );
        let referenciaDuplicada = null;
        for (const candidato of duplicado.rows) {
          const head = await headObjetoR2(candidato.r2_bucket || R2_BUCKET_DEFINITIVO, candidato.r2_key);
          if (head.existe) {
            referenciaDuplicada = { ...candidato, head };
            break;
          }
        }
        if (referenciaDuplicada?.r2_bucket === R2_BUCKET_DEFINITIVO) {
          if (ejecutar) {
            await requirePg().query(
              `UPDATE archivos_solicitante
               SET r2_key=$1,r2_bucket=$2,storage_fuente=$3
               WHERE id=$4`,
              [referenciaDuplicada.r2_key, R2_BUCKET_DEFINITIVO, 'Cloudflare R2 + Render PostgreSQL', row.id]
            );
          }
          resultados.push({ id: row.id, estado: ejecutar ? 'vinculado_duplicado' : 'migrable_duplicado', key: referenciaDuplicada.r2_key });
          continue;
        }

        const destino = await destinoR2FilaHistorica(row);
        const destinoHead = await headObjetoR2(R2_BUCKET_DEFINITIVO, destino.key);
        const tamanoEsperado = Number(row.tamano_bytes || 0);
        if (destinoHead.existe && (!tamanoEsperado || destinoHead.size === tamanoEsperado)) {
          if (ejecutar) {
            await requirePg().query(
              `UPDATE archivos_solicitante
               SET r2_key=$1,r2_bucket=$2,storage_fuente=$3
               WHERE id=$4`,
              [destino.key, R2_BUCKET_DEFINITIVO, 'Cloudflare R2 + Render PostgreSQL', row.id]
            );
          }
          resultados.push({ id: row.id, estado: ejecutar ? 'vinculado_existente' : 'objeto_existente', key: destino.key });
          continue;
        }

        let recuperado = null;
        if (actual.existe && row.r2_key) {
          const origen = await obtenerBufferR2(row.r2_key, row.r2_bucket);
          recuperado = { buffer: origen.buffer, fuente: `Cloudflare R2 ${row.r2_bucket || 'origen'}` };
        } else {
          recuperado = await recuperarBufferFilaHistorica(row);
        }
        if (!recuperado?.buffer?.length) {
          resultados.push({
            id: row.id,
            persona_id: row.persona_id,
            nombre: row.nombre,
            carpeta: row.carpeta,
            estado: row.r2_key ? 'referencia_r2_no_encontrada' : 'sin_fuente_recuperable',
            storage_path: row.storage_path || '',
          });
          continue;
        }

        let keyFinal = destino.key;
        if (destinoHead.existe && destinoHead.size !== recuperado.buffer.length) {
          const ext = path.posix.extname(destino.key);
          const base = ext ? destino.key.slice(0, -ext.length) : destino.key;
          keyFinal = `${base}__${segmentoR2Dinamico(row.id).slice(-16)}${ext}`;
        }
        if (ejecutar) {
          const finalHead = await headObjetoR2(R2_BUCKET_DEFINITIVO, keyFinal);
          if (!finalHead.existe) {
            await r2Client().send(new PutObjectCommand({
              Bucket: R2_BUCKET_DEFINITIVO,
              Key: keyFinal,
              Body: recuperado.buffer,
              ContentType: row.mime_type || r2MimeFromName(row.nombre),
              Metadata: {
                persona_id: segmentoR2Dinamico(row.persona_id, 'sin_persona').slice(0, 120),
                origen: 'auditoria_documental_no_destructiva',
              },
            }));
          }
          await requirePg().query(
            `UPDATE archivos_solicitante
             SET r2_key=$1,r2_bucket=$2,storage_fuente=$3
             WHERE id=$4`,
            [keyFinal, R2_BUCKET_DEFINITIVO, `Cloudflare R2 + Render PostgreSQL (${recuperado.fuente})`, row.id]
          );
        }
        resultados.push({
          id: row.id,
          estado: ejecutar ? 'migrado' : 'migrable',
          fuente: recuperado.fuente,
          key: keyFinal,
          size: recuperado.buffer.length,
        });
      } catch (error) {
        resultados.push({ id: row.id, estado: 'error', error: error.message });
      }
    }
    const resumen = resultados.reduce((acc, item) => {
      acc[item.estado] = (acc[item.estado] || 0) + 1;
      return acc;
    }, {});
    res.json({
      ok: !resultados.some(item => item.estado === 'error'),
      ejecutar,
      bucket: R2_BUCKET_DEFINITIVO,
      offset,
      limit,
      total,
      siguiente_offset: offset + rows.length < total ? offset + rows.length : null,
      resumen,
      resultados,
    });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

app.post('/api/r2/registrar-solicitantes-lote', async (req, res) => {
  try {
    validarAdmin(req.body?.admin_key);
    await ensureRuntimeSchema();
    if (!r2Disponible()) return res.status(503).json({ ok: false, error: 'Cloudflare R2 no esta configurado.' });
    const ejecutar = req.body?.ejecutar === true;
    const offset = Math.max(0, Number(req.body?.offset || 0));
    const limit = Math.max(1, Math.min(Number(req.body?.limit || 50), 100));
    const total = Number((await requirePg().query('SELECT count(*) total FROM solicitudes')).rows[0]?.total || 0);
    const { rows } = await requirePg().query(
      `SELECT s.id,s.persona_id,s.programa_id,s.comite,s.codigo_comite,
              p.nombre persona_nombre,p.rut
       FROM solicitudes s
       LEFT JOIN personas p ON p.id=s.persona_id
       ORDER BY s.id LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const resultados = [];
    for (const row of rows) {
      try {
        const destino = await resolverDestinoR2Documento({
          personaId: row.persona_id,
          programaId: row.programa_id,
          codigoComite: row.codigo_comite,
          comite: row.comite,
        });
        const key = `${destino.prefix}/_REGISTRO_SOLICITANTE.json`;
        const head = await headObjetoR2(R2_BUCKET_DEFINITIVO, key);
        if (!head.existe && ejecutar) {
          const body = Buffer.from(JSON.stringify({
            tipo: 'registro_solicitante',
            solicitud_id: row.id,
            persona_id: row.persona_id,
            persona: row.persona_nombre || '',
            rut: row.rut || '',
            programa_id: row.programa_id || '',
            comite: row.comite || '',
            codigo_comite: row.codigo_comite || '',
            creado_por: 'auditoria_documental_no_destructiva',
            fecha_registro: new Date().toISOString(),
            nota: 'Este registro acredita la carpeta del solicitante aunque todavía no tenga documentos.',
          }, null, 2));
          await r2Client().send(new PutObjectCommand({
            Bucket: R2_BUCKET_DEFINITIVO,
            Key: key,
            Body: body,
            ContentType: 'application/json',
          }));
        }
        resultados.push({ solicitud_id: row.id, persona_id: row.persona_id, estado: head.existe ? 'registro_existente' : ejecutar ? 'registro_creado' : 'registro_pendiente', key });
      } catch (error) {
        resultados.push({ solicitud_id: row.id, persona_id: row.persona_id, estado: 'error', error: error.message });
      }
    }
    const resumen = resultados.reduce((acc, item) => {
      acc[item.estado] = (acc[item.estado] || 0) + 1;
      return acc;
    }, {});
    res.json({
      ok: !resultados.some(item => item.estado === 'error'),
      ejecutar,
      bucket: R2_BUCKET_DEFINITIVO,
      offset,
      limit,
      total,
      siguiente_offset: offset + rows.length < total ? offset + rows.length : null,
      resumen,
      resultados,
    });
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error.message });
  }
});

const carpetaRuralDeComite = (carpeta = '', codigos = []) => {
  const texto = textoRegla(carpeta);
  return texto.includes('RURAL') &&
    codigos.some(codigo => texto.includes(textoRegla(codigo)));
};

const alcanceCopiaDefinitiva = (scope = '') => {
  const normalizado = String(scope || '').trim().toLowerCase();
  const alcances = {
    desmarque: {
      programa: PROGRAMA_DESMARQUE,
      nombre: 'Habitabilidad de Vivienda (DESMARQUE DE VIVIENDA)',
      comite: NOMBRE_COMITE_DESMARQUE,
      prefix: 'habitabilidad/desmarque_vivienda',
      carpetaCoincide: carpeta => textoRegla(carpeta).includes('DESMARQUE'),
      solicitudCoincide: s => {
        const texto = textoRegla(`${s.programa_id || ''} ${s.comite || ''} ${s.codigo_comite || ''}`);
        return texto.includes('HABITABILIDAD') &&
          (texto.includes('DESMARQUE') || String(s.codigo_comite || '') === COMITE_DESMARQUE);
      },
    },
    csp_pioneros: {
      programa: 'csp_urbano',
      nombre: 'Construccion Sitio Propio Urbano',
      comite: 'COMITE DE VIVIENDA URBANO PIONEROS DE LAUTARO',
      prefix: 'csp_urbano/comite_pioneros',
      carpetaCoincide: carpeta => textoRegla(carpeta).includes('CSP') || textoRegla(carpeta).includes('URBANO'),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        const texto = textoRegla(`${s.comite || ''} ${codigo}`);
        return String(s.programa_id || '') === 'csp_urbano' &&
          (['gr1U', 'comite_6'].includes(codigo) || texto.includes('PIONEROS'));
      },
    },
    csp_por_constituir: {
      programa: 'csp_urbano',
      nombre: 'Construccion Sitio Propio Urbano',
      comite: 'COMITE DE VIVIENDA URBANO POR CONSTITUIR',
      prefix: 'csp_urbano/comite_por_constituir',
      carpetaCoincide: carpeta => textoRegla(carpeta).includes('CSP') || textoRegla(carpeta).includes('URBANO'),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        const texto = textoRegla(`${s.comite || ''} ${codigo}`);
        return String(s.programa_id || '') === 'csp_urbano' &&
          (['gr2U', 'comite_7'].includes(codigo) || texto.includes('CONSTITUIR'));
      },
    },
    csp_no_califican: {
      programa: 'csp_urbano',
      nombre: 'Construccion Sitio Propio Urbano',
      comite: 'SOLICITANTES NO CALIFICAN URBANO',
      prefix: 'piloto/csp_urbano/solicitantes_no_califican_urbano',
      carpetaCoincide: carpeta => textoRegla(carpeta).includes('CSP') || textoRegla(carpeta).includes('URBANO'),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        const texto = textoRegla(`${s.comite || ''} ${codigo}`);
        return String(s.programa_id || '') === 'csp_urbano' &&
          (codigo === 'mqine8dw29wd8avcu53' ||
            (texto.includes('NO CALIF') && texto.includes('URBANO')));
      },
    },
    csp_rural_nuevo_hogar: {
      programa: 'csp_rural',
      nombre: 'Construccion Sitio Propio Rural',
      comite: 'COMITE DE VIVIENDA RURAL MI NUEVO HOGAR',
      prefix: 'csp_rural/comite_mi_nuevo_hogar',
      carpetaCoincide: carpeta => carpetaRuralDeComite(carpeta, ['gr1R', 'comite_0']),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        return String(s.programa_id || '') === 'csp_rural' &&
          (['gr1R', 'comite_0'].includes(codigo) || textoRegla(s.comite).includes('MI NUEVO HOGAR'));
      },
    },
    csp_rural_la_fuerza: {
      programa: 'csp_rural',
      nombre: 'Construccion Sitio Propio Rural',
      comite: 'COMITE DE VIVIENDA RURAL LA FUERZA',
      prefix: 'csp_rural/comite_la_fuerza',
      carpetaCoincide: carpeta => carpetaRuralDeComite(carpeta, ['gr2R', 'comite_1']),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        return String(s.programa_id || '') === 'csp_rural' &&
          (['gr2R', 'comite_1'].includes(codigo) || textoRegla(s.comite).includes('LA FUERZA'));
      },
    },
    csp_rural_kume_ruka: {
      programa: 'csp_rural',
      nombre: 'Construccion Sitio Propio Rural',
      comite: 'COMITE DE VIVIENDA RURAL KUME RUKA',
      prefix: 'csp_rural/comite_kume_ruka',
      carpetaCoincide: carpeta => carpetaRuralDeComite(carpeta, ['gr3R', 'comite_2']),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        return String(s.programa_id || '') === 'csp_rural' &&
          (['gr3R', 'comite_2'].includes(codigo) || textoRegla(s.comite).includes('KUME RUKA'));
      },
    },
    csp_rural_newen_mapu: {
      programa: 'csp_rural',
      nombre: 'Construccion Sitio Propio Rural',
      comite: 'COMITE DE VIVIENDA RURAL NEWEN MAPU',
      prefix: 'csp_rural/comite_newen_mapu',
      carpetaCoincide: carpeta => carpetaRuralDeComite(carpeta, ['gr4R', 'comite_3']),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        return String(s.programa_id || '') === 'csp_rural' &&
          (['gr4R', 'comite_3'].includes(codigo) || textoRegla(s.comite).includes('NEWEN MAPU'));
      },
    },
    csp_rural_kimey_ruca: {
      programa: 'csp_rural',
      nombre: 'Construccion Sitio Propio Rural',
      comite: 'COMITE DE VIVIENDA RURAL KIMEY RUCA',
      prefix: 'csp_rural/comite_kimey_ruca',
      carpetaCoincide: carpeta => carpetaRuralDeComite(carpeta, ['gr5R', 'comite_4']),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        return String(s.programa_id || '') === 'csp_rural' &&
          (['gr5R', 'comite_4'].includes(codigo) || textoRegla(s.comite).includes('KIMEY RUCA'));
      },
    },
    csp_rural_por_constituir: {
      programa: 'csp_rural',
      nombre: 'Construccion Sitio Propio Rural',
      comite: 'COMITE DE VIVIENDA RURAL FALTA CONSTITUIRLO',
      prefix: 'csp_rural/comite_por_constituir',
      carpetaCoincide: carpeta => carpetaRuralDeComite(carpeta, ['gr6R', 'comite_5']),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        return String(s.programa_id || '') === 'csp_rural' &&
          (['gr6R', 'comite_5'].includes(codigo) || textoRegla(s.comite).includes('FALTA CONSTITUIRLO'));
      },
    },
    csp_rural_grupo_7: {
      programa: 'csp_rural',
      nombre: 'Construccion Sitio Propio Rural',
      comite: 'GRUPO N° 7 RURAL FALTA CONSTITUIR',
      prefix: 'csp_rural/grupo_7_por_constituir',
      carpetaCoincide: carpeta => carpetaRuralDeComite(carpeta, ['mq5zdzdom843hmfp7io', 'grupo 7']),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        const texto = textoRegla(s.comite);
        return String(s.programa_id || '') === 'csp_rural' &&
          (codigo === 'mq5zdzdom843hmfp7io' || (texto.includes('GRUPO N 7') && texto.includes('RURAL')));
      },
    },
    csp_rural_no_califican: {
      programa: 'csp_rural',
      nombre: 'Construccion Sitio Propio Rural',
      comite: 'SOLICITANTES NO CALIFICA RURAL',
      prefix: 'csp_rural/solicitantes_no_califican',
      carpetaCoincide: carpeta => textoRegla(carpeta).includes('RURAL'),
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        const texto = textoRegla(s.comite);
        return String(s.programa_id || '') === 'csp_rural' &&
          (codigo === 'mqinf245we2vx0umwp' || (texto.includes('NO CALIF') && texto.includes('RURAL')));
      },
    },
    arriendo_regular_2026: {
      programa: 'mp4oal13gw2vpt4eyb',
      nombre: 'Arriendo Regular',
      comite: 'ARRIENDO REGULAR 2026',
      prefix: 'arriendo_regular/2026',
      carpetaCoincide: carpeta => {
        const texto = textoRegla(carpeta);
        return texto.includes('MP4SG9DWG4XWAOX95XA') ||
          (texto.includes('ARRIENDO') && texto.includes('2026'));
      },
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        return String(s.programa_id || '') === 'mp4oal13gw2vpt4eyb' &&
          (codigo === 'mp4sg9dwg4xwaox95xa' || textoRegla(s.comite).includes('ARRIENDO REGULAR 2026'));
      },
    },
    mave_2026: {
      programa: 'mave_rural',
      nombre: 'Mejoramiento de Vivienda Rural',
      comite: 'MAVE 2026',
      prefix: 'mave_rural/2026',
      carpetaCoincide: carpeta => {
        const texto = textoRegla(carpeta);
        return texto.includes('MPB9L65IYTQM9U007S') ||
          (texto.includes('MAVE') && texto.includes('2026'));
      },
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        return String(s.programa_id || '') === 'mave_rural' &&
          (codigo === 'mpb9l65iytqm9u007s' || textoRegla(s.comite).includes('MAVE 2026'));
      },
    },
    termico_3_2026: {
      programa: 'mejoramiento_termico',
      nombre: 'Mejoramiento Termico',
      comite: 'TERMICO 3 2026',
      prefix: 'mejoramiento_termico/termico_3_2026',
      carpetaCoincide: carpeta => {
        const texto = textoRegla(carpeta);
        return texto.includes('MPBFO0XZFLP9HD1ZI1V') ||
          (texto.includes('TERMICO 3') && texto.includes('2026'));
      },
      solicitudCoincide: s => {
        const codigo = String(s.codigo_comite || '').trim();
        return String(s.programa_id || '') === 'mejoramiento_termico' &&
          (codigo === 'mpbfo0xzflp9hd1zi1v' || textoRegla(s.comite).includes('TERMICO 3 2026'));
      },
    },
  };
  return alcances[normalizado] ? { id: normalizado, ...alcances[normalizado] } : null;
};

const listarObjetosR2Prefix = async (bucket, prefix) => {
  const objetos = [];
  let continuationToken;
  do {
    const out = await r2Client().send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: `${limpiarR2Prefix(prefix)}/`,
      ContinuationToken: continuationToken,
      MaxKeys: 1000,
    }));
    objetos.push(...(out.Contents || []).filter(o => o?.Key));
    continuationToken = out.IsTruncated ? out.NextContinuationToken : undefined;
  } while (continuationToken);
  return objetos;
};

app.post('/api/r2/copiar-bucket-definitivo', async (req, res) => {
  try {
    validarAdmin(req.body?.admin_key);
    await ensureRuntimeSchema();
    if (!r2Disponible()) return res.status(503).json({ ok: false, error: 'Cloudflare R2 no esta configurado.' });

    const cfg = r2Config();
    const alcance = alcanceCopiaDefinitiva(req.body?.scope);
    if (!alcance) {
      return res.status(400).json({
        ok: false,
        error: 'Alcance invalido.',
        permitidos: [
          'desmarque', 'csp_pioneros', 'csp_por_constituir', 'csp_no_califican',
          'csp_rural_nuevo_hogar', 'csp_rural_la_fuerza', 'csp_rural_kume_ruka',
          'csp_rural_newen_mapu', 'csp_rural_kimey_ruca', 'csp_rural_por_constituir',
          'csp_rural_grupo_7', 'csp_rural_no_califican',
          'arriendo_regular_2026', 'mave_2026', 'termico_3_2026',
        ],
      });
    }
    if (cfg.bucket === R2_BUCKET_DEFINITIVO) {
      return res.status(409).json({ ok: false, error: 'El bucket de origen y el definitivo no pueden ser el mismo.' });
    }

    const lote = Math.max(1, Math.min(Number(req.body?.limit || 40), 100));
    const origen = await listarObjetosR2Prefix(cfg.bucket, alcance.prefix);
    const destinoAntes = await listarObjetosR2Prefix(R2_BUCKET_DEFINITIVO, alcance.prefix);
    const keysDestino = new Set(destinoAntes.map(o => o.Key));
    const pendientesR2 = origen.filter(o => !keysDestino.has(o.Key));
    const copiadosR2 = [];
    const subidosDesdePostgres = [];
    const errores = [];

    for (const objeto of pendientesR2.slice(0, lote)) {
      try {
        const copySource = `/${cfg.bucket}/${String(objeto.Key).split('/').map(encodeURIComponent).join('/')}`;
        await r2Client().send(new CopyObjectCommand({
          Bucket: R2_BUCKET_DEFINITIVO,
          Key: objeto.Key,
          CopySource: copySource,
          MetadataDirective: 'COPY',
        }));
        keysDestino.add(objeto.Key);
        copiadosR2.push({ key: objeto.Key, size: Number(objeto.Size || 0) });
      } catch (e) {
        errores.push({ etapa: 'r2_a_r2', key: objeto.Key, error: e.message });
      }
    }

    let candidatosPostgres = [];
    if (pendientesR2.length <= lote) {
      const { rows: solicitudesRows } = await requirePg().query(
        `SELECT persona_id, persona_nombre, programa_id, comite, codigo_comite, tipo_comite
         FROM solicitudes
         WHERE persona_id IS NOT NULL`
      );
      const solicitudesAlcance = solicitudesRows.filter(alcance.solicitudCoincide);
      const personaIds = [...new Set(solicitudesAlcance.map(s => String(s.persona_id || '').trim()).filter(Boolean))];
      if (personaIds.length) {
        const { rows: personasRows } = await requirePg().query(
          `SELECT id, nombre, rut FROM personas WHERE id = ANY($1::text[])`,
          [personaIds]
        );
        const personasPorId = new Map(personasRows.map(p => [String(p.id), p]));
        const { rows: archivosRows } = await requirePg().query(
          `SELECT id, persona_id, nombre, carpeta, data_url, mime_type
           FROM archivos_solicitante
           WHERE persona_id = ANY($1::text[])
             AND nombre IS NOT NULL
             AND data_url IS NOT NULL
           ORDER BY persona_id, nombre, id`,
          [personaIds]
        );
        const candidatosPorKey = new Map();
        archivosRows
          .filter(row => alcance.carpetaCoincide(row.carpeta || ''))
          .map(row => {
            const persona = personasPorId.get(String(row.persona_id)) || { id: row.persona_id };
            const rutSegmento = r2FolderSegment(persona.rut || persona.id, String(persona.id || 'solicitante'));
            const nombreSegmento = r2FolderSegment(persona.nombre, 'solicitante');
            const key = r2ObjectKey(`${alcance.prefix}/${rutSegmento}_${nombreSegmento}`, row.nombre);
            return { ...row, persona, key };
          })
          .filter(row => !keysDestino.has(row.key))
          .forEach(row => {
            if (!candidatosPorKey.has(row.key)) candidatosPorKey.set(row.key, row);
          });
        candidatosPostgres = [...candidatosPorKey.values()];

        const cupoPostgres = Math.max(0, lote - copiadosR2.length);
        for (const row of candidatosPostgres.slice(0, cupoPostgres)) {
          try {
            const buffer = dataUrlABuffer(row.data_url);
            if (!buffer.length) {
              errores.push({ etapa: 'postgres_a_r2', persona_id: row.persona_id, nombre: row.nombre, error: 'sin_contenido' });
              continue;
            }
            await r2Client().send(new PutObjectCommand({
              Bucket: R2_BUCKET_DEFINITIVO,
              Key: row.key,
              Body: buffer,
              ContentType: row.mime_type || r2MimeFromName(row.nombre),
            }));
            keysDestino.add(row.key);
            subidosDesdePostgres.push({
              persona_id: row.persona_id,
              solicitante: row.persona.nombre || '',
              nombre: row.nombre,
              key: row.key,
              size: buffer.length,
            });
          } catch (e) {
            errores.push({ etapa: 'postgres_a_r2', persona_id: row.persona_id, nombre: row.nombre, error: e.message });
          }
        }
      }
    }

    const destinoDespues = await listarObjetosR2Prefix(R2_BUCKET_DEFINITIVO, alcance.prefix);
    const totalBytes = destinoDespues.reduce((total, o) => total + Number(o.Size || 0), 0);
    const pendientesOrigen = Math.max(0, pendientesR2.length - copiadosR2.length);
    const pendientesPostgres = Math.max(0, candidatosPostgres.length - subidosDesdePostgres.length);

    res.json({
      ok: errores.length === 0,
      scope: alcance.id,
      programa: alcance.nombre,
      comite: alcance.comite,
      bucket_origen: cfg.bucket,
      bucket_destino: R2_BUCKET_DEFINITIVO,
      prefix: alcance.prefix,
      lote,
      origen_r2_encontrados: origen.length,
      copiados_r2_este_lote: copiadosR2.length,
      subidos_postgres_este_lote: subidosDesdePostgres.length,
      objetos_destino: destinoDespues.length,
      bytes_destino: totalBytes,
      pendientes_r2: pendientesOrigen,
      pendientes_postgres_estimados: pendientesPostgres,
      completo: pendientesOrigen === 0 && pendientesPostgres === 0 && errores.length === 0,
      errores,
      copiados_r2: copiadosR2,
      subidos_postgres: subidosDesdePostgres,
      mensaje: 'Copia no destructiva terminada. No se borraron objetos ni se actualizaron referencias en PostgreSQL.',
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.post('/api/r2/vincular-bucket-definitivo', async (req, res) => {
  try {
    validarAdmin(req.body?.admin_key);
    await ensureRuntimeSchema();
    if (!r2Disponible()) return res.status(503).json({ ok: false, error: 'Cloudflare R2 no esta configurado.' });

    const alcance = alcanceCopiaDefinitiva(req.body?.scope);
    if (!alcance) return res.status(400).json({ ok: false, error: 'Alcance invalido.' });

    const lote = Math.max(1, Math.min(Number(req.body?.limit || 100), 100));
    const objetosDestino = await listarObjetosR2Prefix(R2_BUCKET_DEFINITIVO, alcance.prefix);
    const keysDestino = new Set(objetosDestino.map(o => o.Key));
    const { rows: solicitudesRows } = await requirePg().query(
      `SELECT persona_id, persona_nombre, programa_id, comite, codigo_comite, tipo_comite
       FROM solicitudes
       WHERE persona_id IS NOT NULL`
    );
    const personaIds = [...new Set(
      solicitudesRows
        .filter(alcance.solicitudCoincide)
        .map(s => String(s.persona_id || '').trim())
        .filter(Boolean)
    )];
    if (!personaIds.length) {
      return res.json({ ok: true, scope: alcance.id, vinculados_este_lote: 0, pendientes: 0, completo: true, errores: [] });
    }

    const { rows: personasRows } = await requirePg().query(
      `SELECT id, nombre, rut FROM personas WHERE id = ANY($1::text[])`,
      [personaIds]
    );
    const personasPorId = new Map(personasRows.map(p => [String(p.id), p]));
    const { rows: archivosRows } = await requirePg().query(
      `SELECT id, persona_id, nombre, carpeta, data_url, r2_key, r2_bucket
       FROM archivos_solicitante
       WHERE persona_id = ANY($1::text[])
         AND nombre IS NOT NULL
         AND (data_url IS NOT NULL OR r2_key IS NOT NULL)
       ORDER BY persona_id, nombre, id`,
      [personaIds]
    );

    const candidatos = archivosRows
      .filter(row => alcance.carpetaCoincide(row.carpeta || ''))
      .map(row => {
        const persona = personasPorId.get(String(row.persona_id)) || { id: row.persona_id };
        const rutSegmento = r2FolderSegment(persona.rut || persona.id, String(persona.id || 'solicitante'));
        const nombreSegmento = r2FolderSegment(persona.nombre, 'solicitante');
        const keyCalculada = r2ObjectKey(`${alcance.prefix}/${rutSegmento}_${nombreSegmento}`, row.nombre);
        const key = row.r2_key && keysDestino.has(row.r2_key) ? row.r2_key : keyCalculada;
        return { ...row, key };
      })
      .filter(row =>
        keysDestino.has(row.key) &&
        (row.r2_key !== row.key || row.r2_bucket !== R2_BUCKET_DEFINITIVO)
      );

    const vinculados = [];
    const errores = [];
    for (const row of candidatos.slice(0, lote)) {
      try {
        await requirePg().query(
          `UPDATE archivos_solicitante
           SET r2_key=$1, r2_bucket=$2, storage_fuente=$3
           WHERE id=$4`,
          [row.key, R2_BUCKET_DEFINITIVO, 'Cloudflare R2 + Render PostgreSQL', row.id]
        );
        vinculados.push({ id: row.id, persona_id: row.persona_id, nombre: row.nombre, key: row.key });
      } catch (e) {
        errores.push({ id: row.id, persona_id: row.persona_id, nombre: row.nombre, error: e.message });
      }
    }

    res.json({
      ok: errores.length === 0,
      scope: alcance.id,
      programa: alcance.nombre,
      comite: alcance.comite,
      bucket: R2_BUCKET_DEFINITIVO,
      objetos_destino: objetosDestino.length,
      vinculados_este_lote: vinculados.length,
      pendientes: Math.max(0, candidatos.length - vinculados.length),
      completo: candidatos.length === vinculados.length && errores.length === 0,
      errores,
      vinculados,
      mensaje: 'Referencias R2 vinculadas. Se conservaron los respaldos data_url y los objetos anteriores.',
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});

app.post('/carpeta/{*path}', (req, res) => {
  const carpetaRel = getWildcard(req);
  const carpeta = safeDocsPath(carpetaRel);
  if (!fs.existsSync(carpeta)) fs.mkdirSync(carpeta, { recursive: true });
  res.json({ ok: true });
});

app.post('/subir/{*path}', upload.single('archivo'), async (req, res) => {
  try {
    const carpetaRel = getWildcard(req);
    validarCarpetaDocumentoNormal([{ carpeta: carpetaRel }]);
    const nombre = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const mimeType = req.file.mimetype || 'application/octet-stream';
    const dataUrl = 'data:' + mimeType + ';base64,' + req.file.buffer.toString('base64');
    // persona_id enviado por el frontend (más confiable que extraer del RUT)
    const personaId = req.body?.persona_id || req.query?.persona_id || null;

    // Guardar en disco como caché
    try {
      const carpetaPath = safeDocsPath(carpetaRel);
      if (!fs.existsSync(carpetaPath)) fs.mkdirSync(carpetaPath, { recursive: true });
      fs.writeFileSync(path.join(carpetaPath, nombre), req.file.buffer);
    } catch(e) { console.warn('[subir] disco:', e.message); }

    // Guardar en PostgreSQL (fuente permanente)
    if (pgPool && personaId) {
      try {
        await requirePg().query(
          `INSERT INTO archivos_solicitante (id, persona_id, nombre, carpeta, data_url, mime_type)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT(id) DO UPDATE SET
             data_url=CASE
               WHEN archivos_solicitante.r2_key IS NOT NULL THEN archivos_solicitante.data_url
               ELSE EXCLUDED.data_url
             END,
             mime_type=EXCLUDED.mime_type,
             carpeta=EXCLUDED.carpeta`,
          [archivoRegistroId(personaId, carpetaRel, nombre), personaId, nombre, carpetaRel, dataUrl, mimeType]
        );
        console.log('[subir] Guardado en PG:', nombre, 'persona:', personaId);
      } catch(e) { console.warn('[subir] PG error:', e.message); }
    } else if (!personaId) {
      console.warn('[subir] Sin persona_id — solo en disco:', nombre);
    }

    // SQLite local
    try { db.prepare('INSERT OR REPLACE INTO archivos (id, carpeta, nombre) VALUES (?, ?, ?)').run(carpetaRel + '/' + nombre, carpetaRel, nombre); } catch {}

    res.json({ ok: true, nombre });
  } catch(e) {
    console.error('[subir] Error:', e.message);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.get('/archivos/{*path}', async (req, res) => {
  const carpetaRel = getWildcard(req);
  const archivosSet = new Set();

  // 1. Filesystem (incluye archivos del repositorio git — siempre disponibles)
  const carpetaPath = safeDocsPath(carpetaRel);
  if (fs.existsSync(carpetaPath)) {
    try {
      fs.readdirSync(carpetaPath)
        .filter(item => { try { return fs.statSync(path.join(carpetaPath, item)).isFile(); } catch { return false; } })
        .forEach(n => archivosSet.add(n));
    } catch {}
  }

  // 2. SQLite local (archivos recientes en disco)
  try {
    db.prepare('SELECT nombre FROM archivos WHERE carpeta = ? ORDER BY creado DESC').all(carpetaRel)
      .forEach(r => archivosSet.add(r.nombre));
  } catch {}

  // 3. PostgreSQL (archivos guardados permanentemente — más importante)
  if (pgPool) {
    try {
      const { rows } = await requirePg().query(
        `SELECT nombre FROM archivos_solicitante
         WHERE carpeta=$1
           AND nombre IS NOT NULL
           AND (data_url IS NOT NULL OR r2_key IS NOT NULL)`,
        [carpetaRel]
      );
      rows.forEach(r => archivosSet.add(r.nombre));
    } catch(e) { console.warn('[archivos list PG]', e.message); }
  }

  res.json([...archivosSet]);
});


// ─── HELPER CENTRAL: servir archivo desde PostgreSQL ─────────────────────────
async function servirDesdeDB(req, res, nombre, carpeta) {
  if (!pgPool) return false;
  try {
    // Buscar por carpeta exacta + nombre (más preciso)
    let rows = [];
    if (carpeta) {
      const r = await requirePg().query(
        `SELECT data_url, mime_type, r2_key, r2_bucket FROM archivos_solicitante
         WHERE nombre=$1 AND carpeta=$2 AND (data_url IS NOT NULL OR r2_key IS NOT NULL) LIMIT 1`,
        [nombre, carpeta]
      );
      rows = r.rows;
    }
    if (!rows.length || (!rows[0].data_url && !rows[0].r2_key)) return false;
    if (!rows[0].data_url && rows[0].r2_key) {
      await servirObjetoR2(req, res, { bucket: rows[0].r2_bucket || r2Config().bucket, key: rows[0].r2_key, nombre });
      return true;
    }
    const dataUrl = rows[0].data_url;
    const mime = rows[0].mime_type || 'application/octet-stream';
    if (dataUrl.startsWith('data:')) {
      const buf = dataUrlABuffer(dataUrl);
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Disposition', 'inline; filename="' + encodeURIComponent(nombre) + '"');
      res.send(buf);
      return true;
    }
    res.setHeader('Content-Type', mime.includes('html') ? 'text/html' : mime);
    res.send(dataUrl);
    return true;
  } catch(e) { console.warn('[servirDesdeDB]', e.message); return false; }
}

// Servir archivo generado guardado en archivos_solicitante.data_url
app.get('/archivo-generado/:personaId/:nombre', async (req, res) => {
  try {
    const { personaId, nombre } = req.params;
    if (!pgPool) return res.status(503).json({ error: 'Sin conexión a BD' });
    const { rows } = await requirePg().query(
      'SELECT data_url, mime_type, r2_key, r2_bucket FROM archivos_solicitante WHERE persona_id=$1 AND nombre=$2 LIMIT 1',
      [personaId, decodeURIComponent(nombre)]
    );
    if (!rows.length || (!rows[0].data_url && !rows[0].r2_key)) return res.status(404).json({ error: 'Archivo no encontrado' });
    if (!rows[0].data_url && rows[0].r2_key) {
      const nombreArchivo = decodeURIComponent(nombre);
      return servirObjetoR2(req, res, {
        bucket: rows[0].r2_bucket || r2Config().bucket,
        key: rows[0].r2_key,
        nombre: nombreArchivo,
      });
    }
    const dataUrl = rows[0].data_url;
    const mimeType = rows[0].mime_type || 'application/octet-stream';
    // Puede ser dataUrl (data:...;base64,...) o HTML plano
    if (dataUrl.startsWith('data:')) {
      const header = dataUrl.slice(0, dataUrl.indexOf(','));
      const mime = header.replace('data:', '').replace(';base64', '').split(';')[0] || mimeType;
      const buf = dataUrlABuffer(dataUrl);
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(decodeURIComponent(nombre))}"`);
      return res.send(buf);
    }
    // HTML plano
    res.setHeader('Content-Type', mimeType.includes('html') ? 'text/html' : mimeType);
    res.send(dataUrl);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/archivo-local/{*path}', async (req, res) => {
  try {
    const fullRel = getWildcard(req);
    const lastSlash = fullRel.lastIndexOf('/');
    if (lastSlash === -1) return res.status(400).json({ error: 'Ruta invalida' });
    const carpetaRel = fullRel.substring(0, lastSlash);
    const archivo = fullRel.substring(lastSlash + 1);
    // 1. Disco
    const encontrado = buscarArchivoLocal(carpetaRel, archivo);
    if (encontrado) return res.sendFile(encontrado);
    // 2. PostgreSQL
    if (await servirDesdeDB(req, res, archivo, carpetaRel)) return;
    res.status(404).json({ error: 'Archivo no encontrado.' });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.delete('/archivos/{*path}', async (req, res) => {
  try {
    const fullRel = getWildcard(req);
    const lastSlash = fullRel.lastIndexOf('/');
    if (lastSlash === -1) return res.status(400).json({ error: 'Ruta inválida' });
    const carpetaRel = fullRel.substring(0, lastSlash);
    const archivo = fullRel.substring(lastSlash + 1);
    // 1. Archivar del disco (papelera)
    try { const fp = safeDocsPath(carpetaRel, archivo); archivarArchivoLocal(fp, carpetaRel, archivo); } catch {}
    // 2. SQLite
    try { db.prepare('DELETE FROM archivos WHERE carpeta = ? AND nombre = ?').run(carpetaRel, archivo); } catch {}
    // 3. PostgreSQL — marcar data_url como NULL (no borrar el registro para auditoría)
    if (pgPool) {
      try {
        await requirePg().query(
          `UPDATE archivos_solicitante
           SET data_url=NULL, mime_type=NULL, r2_key=NULL, r2_bucket=NULL, storage_fuente=NULL
           WHERE carpeta=$1 AND nombre=$2`,
          [carpetaRel, archivo]
        );
      } catch(e) { console.warn('[delete PG]', e.message); }
    }
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Fallback /files/: disco → PostgreSQL
app.use('/files', async (req, res) => {
  try {
    const partes = req.path.split('/').filter(Boolean);
    const nombre = decodeURIComponent(partes.pop() || '');
    const carpeta = partes.join('/');
    if (!nombre) return res.status(404).json({ error: 'Nombre vacío.' });
    // Los documentos generados (.html) tienen respaldo en PostgreSQL. Priorizar BD
    // evita abrir copias físicas antiguas o dañadas como texto ilegible.
    if (nombre.toLowerCase().endsWith('.html') && await servirDesdeDB(req, res, nombre, carpeta)) return;
    // 1. Buscar en disco con búsqueda fuzzy
    const encontrado = buscarArchivoLocal(carpeta, nombre);
    if (encontrado) return res.sendFile(encontrado);
    // 2. PostgreSQL
    if (await servirDesdeDB(req, res, nombre, carpeta)) return;
    res.status(404).json({ error: 'Archivo no encontrado.' });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── RENOMBRAR CARPETA ────────────────────────────────────────────────────────
app.post('/renombrar-carpeta', (req, res) => {
  try {
    const { origen, destino } = req.body;
    const carpetaOrigen = safeDocsPath(origen);
    const carpetaDestino = safeDocsPath(destino);
    if (fs.existsSync(carpetaOrigen) && origen !== destino) {
      if (!fs.existsSync(carpetaDestino)) fs.mkdirSync(carpetaDestino, { recursive: true });
      // Mover todos los archivos
      const archivos = fs.readdirSync(carpetaOrigen);
      for (const arch of archivos) {
        fs.renameSync(path.join(carpetaOrigen, arch), path.join(carpetaDestino, arch));
      }
      fs.rmdirSync(carpetaOrigen);
    }
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── GENERADOR DE DOCUMENTOS HTML ────────────────────────────────────────────

function fechaEspanol(fecha) {
  const meses = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const d = fecha ? new Date(fecha) : new Date();
  return `${d.getDate()} de ${meses[d.getMonth()]} de ${d.getFullYear()}`;
}

function formatRut(rut) {
  if (!rut) return '';
  const limpio = rut.replace(/[^0-9kK]/g, '');
  if (limpio.length < 2) return rut;
  const dv = limpio.slice(-1).toUpperCase();
  const num = limpio.slice(0, -1);
  return num.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + '-' + dv;
}

function estilosBase() {
  return `
    *{box-sizing:border-box;margin:0;padding:0}
    @media print{
      @page{size:A4;margin:2cm 2cm 3cm 2cm}
      body{print-color-adjust:exact;-webkit-print-color-adjust:exact}
      .btn-imprimir{display:none!important}
      .pie-pagina{position:fixed;bottom:0.4cm;left:0;right:0;border-top:1px solid #ccc}
    }
    body{font-family:Arial,sans-serif;font-size:11pt;line-height:1.6;color:#000;background:#e8e8e8}
    .pagina{max-width:21cm;margin:0 auto;background:#fff;padding:2cm;min-height:29.7cm;position:relative}
    .encabezado{text-align:center;margin-bottom:18px}
    .municipalidad{font-size:19pt;font-weight:bold;color:#1e3a5f;letter-spacing:.5px}
    .departamento{font-size:10.5pt;font-weight:bold;color:#1e3a5f;margin-top:3px}
    .separador{border:none;border-top:2.5px solid #1e3a5f;margin:10px 0 18px}
    .bold{font-weight:bold}
    p{margin:3px 0}
    .espacio{margin-top:10px}
    .espacio-grande{margin-top:28px}
    .firma-section{margin-top:60px;text-align:center}
    .ind{padding-left:72px}
    .pie-pagina{margin-top:32px;padding-top:7px;border-top:1px solid #ccc;text-align:center;font-size:9pt;color:#666;font-style:italic}
    .btn-imprimir{display:block;margin:0 auto 18px;padding:9px 26px;background:#1e3a5f;color:#fff;border:none;border-radius:8px;font-size:11.5pt;cursor:pointer;font-family:Arial}
    .btn-imprimir:hover{background:#2a4f7f}
    table{border-collapse:collapse;width:100%}
    th,td{border:1px solid #999;padding:7px 10px;vertical-align:top}
    th{background:#1e3a5f;color:#fff;font-weight:bold}
    .td-label{background:#D0E4F7;font-weight:bold}
    .ref-fila{display:flex;justify-content:space-between;margin-bottom:14px}
  `;
}

function htmlDoc(title, body) {
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>${estilosBase()}</style>
</head>
<body>
<div class="pagina">
<button class="btn-imprimir" onclick="window.print()">&#128424; Imprimir / Guardar PDF</button>
${body}
<div class="pie-pagina">Propietario del software: JACC</div>
</div>
</body>
</html>`;
}

function encabezadoHTML() {
  return `<div class="encabezado">
  <div class="municipalidad">MUNICIPALIDAD DE LAUTARO</div>
  <div class="departamento">DEPARTAMENTO DE VIVIENDA E INFRAESTRUCTURA</div>
  <hr class="separador">
</div>`;
}

function guardarHtml(carpeta, nombreArchivo, html) {
  if (!carpeta) return;
  const carpetaPath = safeDocsPath(carpeta);
  if (!fs.existsSync(carpetaPath)) fs.mkdirSync(carpetaPath, { recursive: true });
  fs.writeFileSync(safeDocsPath(carpeta, nombreArchivo), html, 'utf8');
}

// Guardar HTML generado en el frontend dentro de la carpeta del solicitante
app.post('/guardar-html/{*path}', (req, res) => {
  try {
    const carpetaRel = getWildcard(req);
    const { nombre, html } = req.body;
    if (!nombre || !html) return res.status(400).json({ error: 'Faltan campos' });
    const carpetaPath = safeDocsPath(carpetaRel);
    if (!fs.existsSync(carpetaPath)) fs.mkdirSync(carpetaPath, { recursive: true });
    fs.writeFileSync(safeDocsPath(carpetaRel, nombre), html, 'utf8');
    try { db.prepare('INSERT OR REPLACE INTO archivos (id, carpeta, nombre) VALUES (?, ?, ?)').run(`${carpetaRel}/${nombre}`, carpetaRel, nombre); } catch {}
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ─── ENDPOINTS HTML ───────────────────────────────────────────────────────────

// GENERAR MEMO
app.post('/generar/memo', (req, res) => {
  try {
    const { numero, nombre, rut, direccion, coordenadas, problemas, carpeta } = req.body;
    const fecha = fechaEspanol(new Date());
    const listaProblemas = Array.isArray(problemas) && problemas.length > 0 ? problemas : [''];

    const problemasHtml = listaProblemas.map((p, i) =>
      `<p class="ind">${i + 1}.- ${p || ''}</p><div class="espacio"></div>`
    ).join('');

    const body = `
${encabezadoHTML()}
<div class="ref-fila">
  <div>
    <p><span class="bold">MEMO N°:</span> ${numero}</p>
    <p><span class="bold">MAT:</span> Solicitud evaluación de vivienda</p>
  </div>
  <div style="text-align:right">
    <p><span class="bold">LAUTARO,</span> ${fecha}</p>
  </div>
</div>
<p><span class="bold">DE &nbsp;&nbsp;&nbsp;:</span> &nbsp;<span class="bold">MARCELO CIFUENTES VÁSQUEZ</span></p>
<p class="ind">ENCARGADO ENTIDAD PATROCINANTE</p>
<p class="ind">MUNICIPALIDAD DE LAUTARO.</p>
<div class="espacio"></div>
<p><span class="bold">A &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;:</span> &nbsp;<span class="bold">SEÑOR EDUARDO BUSTOS VALDEBENITO</span></p>
<p class="ind">DIRECTOR DE OBRAS</p>
<p class="ind">MUNICIPALIDAD DE LAUTARO</p>
<p class="ind">PRESENTE.</p>
<div class="espacio"></div>
<p class="ind">Junto con saludar cordialmente, me permito informar a Ud., el ingreso de una solicitud para evaluar vivienda de:</p>
<div class="espacio"></div>
<p><span class="bold">NOMBRE:</span> ${(nombre || '').toUpperCase()}</p>
<div class="espacio"></div>
<p><span class="bold">RUT:</span> ${rut || ''}</p>
<div class="espacio"></div>
<p><span class="bold">DIRECCIÓN:</span> ${(direccion || '').toUpperCase()}</p>
<div class="espacio"></div>
<p><span class="bold">Coordenadas:</span> ${coordenadas || ''}</p>
<div class="espacio"></div>
<p class="bold">PROBLEMAS DE LA VIVIENDA:</p>
<div class="espacio"></div>
${problemasHtml}
<p class="bold">ADJUNTO:</p>
<div class="espacio"></div>
<p>- Rut del propietario.</p>
<p>- Informe de evaluación previa. vivienda revisada por JACC.</p>
<p>- Escritura u otro que acredite la propiedad de la vivienda.</p>
<div class="firma-section">
  <p>Sin otro particular, saluda atentamente a Usted.,</p>
  <div class="espacio-grande"></div>
  <p class="bold">MARCELO CIFUENTES VÁSQUEZ</p>
  <p class="bold">ENCARGADO DE ENTIDAD PATROCINANTE</p>
  <p class="bold">MUNICIPALIDAD DE LAUTARO</p>
</div>
<div class="espacio"></div>
<p>MCV/mcv</p>
<div class="espacio"></div>
<p class="bold">DISTRIBUCIÓN:</p>
<p>- Destinatario</p>
<p>- Archivo Vivienda</p>`;

    const html = htmlDoc(`Memorándum N° ${numero}`, body);
    const nombreArchivo = `MEMO_${numero.replace(/[^a-zA-Z0-9]/g, '_')}_${(nombre || '').split(' ')[0]}.html`;
    guardarHtml(carpeta, nombreArchivo, html);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// GENERAR CARTA SERVIU
app.post('/generar/carta', (req, res) => {
  try {
    const { numero, nombre, rut, carpeta } = req.body;
    const fecha = fechaEspanol(new Date());

    const body = `
${encabezadoHTML()}
<p><span class="bold">CNº &nbsp;&nbsp;&nbsp;:</span> &nbsp;<span class="bold">${numero}</span></p>
<div class="espacio"></div>
<p><span class="bold">MAT &nbsp;&nbsp;:</span> &nbsp;Lo que indica</p>
<div class="espacio"></div>
<p><span class="bold">LAUTARO,</span> ${fecha}</p>
<div class="espacio"></div>
<p><span class="bold">DE &nbsp;&nbsp;&nbsp;:</span> &nbsp;<span class="bold">MARCELO CIFUENTES VÁSQUEZ</span></p>
<p class="ind">ENCARGADO ENTIDAD PATROCINANTE</p>
<p class="ind">MUNICIPALIDAD DE LAUTARO.</p>
<div class="espacio"></div>
<p><span class="bold">A &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;:</span> &nbsp;<span class="bold">SEÑOR JOSÉ LUIS SEPÚLVEDA SOZA</span></p>
<p class="ind">DIRECTOR DE SERVIU</p>
<p class="ind">REGIÓN DE LA ARAUCANÍA</p>
<p class="ind">PRESENTE.</p>
<div class="espacio-grande"></div>
<p class="ind">Junto con saludar cordialmente, me permito informar a Ud., el ingreso de una solicitud para quitar la marca de subsidio de vivienda registrado en el sistema a nombre de <strong>${(nombre || '').toUpperCase()}</strong>, RUT: ${rut || ''}.</p>
<div class="firma-section">
  <p>Sin otro particular, saluda atentamente a Usted.,</p>
  <div class="espacio-grande"></div>
  <p class="bold">MARCELO CIFUENTES VÁSQUEZ</p>
  <p class="bold">ENCARGADO DE ENTIDAD PATROCINANTE</p>
  <p class="bold">MUNICIPALIDAD DE LAUTARO</p>
</div>
<div class="espacio"></div>
<p>MCV/mcv</p>
<div class="espacio"></div>
<p class="bold">DISTRIBUCIÓN:</p>
<p>- Destinatario</p>
<p>- Archivo Vivienda</p>`;

    const html = htmlDoc(`Carta SERVIU N° ${numero}`, body);
    const nombreArchivo = `CARTA_${numero.replace(/[^a-zA-Z0-9]/g, '_')}_${(nombre || '').split(' ')[0]}.html`;
    guardarHtml(carpeta, nombreArchivo, html);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// GENERAR SOLICITUD 2026
app.post('/generar/solicitud', (req, res) => {
  try {
    const { nombre, rut, direccion, telefono, subsidio, anioSubsidio, carpeta } = req.body;
    const hoy = new Date();
    const fechaStr = `${String(hoy.getDate()).padStart(2, '0')}/${String(hoy.getMonth() + 1).padStart(2, '0')}/${hoy.getFullYear()}`;

    const fila = (label, value) => `
      <tr>
        <td class="td-label" style="width:38%">${label}</td>
        <td>${value || ''}</td>
      </tr>`;

    const checkFila = (label) => `
      <tr>
        <td style="width:36px;text-align:center;font-weight:bold">☐</td>
        <td>${label}</td>
      </tr>`;

    const body = `
<p class="bold" style="text-align:center;font-size:13pt;margin-bottom:14px">Formulario de Habilitación Vivienda Inhabitable/Siniestrada</p>
<p style="margin-bottom:14px">Solicito habilitación para poder postular a un nuevo subsidio habitacional, en razón a la inhabitabilidad y/o siniestro sufrido en mi vivienda.</p>
<table style="margin-bottom:16px">
  <tbody>
    ${fila('NOMBRE BENEFICIARIO', (nombre || '').toUpperCase())}
    ${fila('RUT', rut || '')}
    ${fila('COMUNA', 'LAUTARO')}
    ${fila('DIRECCIÓN', (direccion || '').toUpperCase())}
    ${fila('TELÉFONO', telefono || '')}
    ${fila('CORREO ELECTRÓNICO', 'Jcampos@munilautaro.cl')}
    ${fila('SUBSIDIO ADJUDICADO', subsidio || '')}
    ${fila('AÑO DEL SUBSIDIO', anioSubsidio || '')}
  </tbody>
</table>
<table>
  <thead>
    <tr><th colspan="2" style="text-align:left">DOCUMENTOS A ADJUNTAR</th></tr>
  </thead>
  <tbody>
    ${checkFila('Fotocopia de cédula de Identidad por ambos lados.')}
    ${checkFila('DOCUMENTO DOM')}
    ${checkFila('Registro de Propiedad otorgado por Conservador de Bienes Raíces.')}
  </tbody>
</table>
<div style="margin-top:40px;display:flex;justify-content:space-between">
  <p>FIRMA: ___________________________</p>
  <p><span class="bold">Fecha:</span> ${fechaStr}</p>
</div>`;

    const html = htmlDoc('Formulario de Habilitación', body);
    const nombreArchivo = `SOLICITUD_${(nombre || '').split(' ')[0]}_${fechaStr.replace(/\//g, '-')}.html`;
    guardarHtml(carpeta, nombreArchivo, html);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// GENERAR INFORME JACC
app.post('/generar/informe-jacc', (req, res) => {
  try {
    const { nombre, rut, telefono, direccion, coordenadas, programa, anio, carpeta, filas } = req.body;
    const rutFormateado = formatRut(rut);

    const filasHtml = (filas || []).map(fila => {
      const imgHtml = fila.imagenBase64
        ? `<img src="data:${fila.mimeType || 'image/jpeg'};base64,${fila.imagenBase64}" style="width:7cm;height:auto;display:block;margin:0 auto;max-width:100%">`
        : '<span style="color:#aaa;font-size:9pt">Sin imagen</span>';
      return `<tr>
        <td style="text-align:center;font-weight:bold;width:50px">${fila.numero}</td>
        <td>${fila.descripcion || ''}</td>
        <td style="text-align:center;width:8.5cm;padding:6px">${imgHtml}</td>
      </tr>`;
    }).join('');

    const body = `
${encabezadoHTML()}
<p class="bold" style="text-align:center;font-size:13pt;margin-bottom:18px">INFORME TÉCNICO DE VISITA JACC</p>
<p class="bold" style="margin-bottom:8px">I. ANTECEDENTES DEL BENEFICIARIO</p>
<table style="margin-bottom:18px">
  <tbody>
    <tr><td class="td-label" style="width:35%">NOMBRE BENEFICIARIO</td><td>${(nombre || '').toUpperCase()}</td></tr>
    <tr><td class="td-label">RUT</td><td>${rutFormateado}</td></tr>
    <tr><td class="td-label">TELÉFONO</td><td>${telefono || ''}</td></tr>
    <tr><td class="td-label">DIRECCIÓN</td><td>${(direccion || '').toUpperCase()}</td></tr>
    ${coordenadas ? `<tr><td class="td-label">COORDENADAS</td><td>${coordenadas}</td></tr>` : ''}
    <tr><td class="td-label">AÑO Y TIPO DE SUBSIDIO</td><td>${programa || ''}${anio ? ' &mdash; ' + anio : ''}</td></tr>
  </tbody>
</table>
<p class="bold" style="margin-bottom:8px">II. REGISTRO FOTOGRÁFICO</p>
<table>
  <thead>
    <tr>
      <th style="width:50px">N° Foto</th>
      <th>Estado de la Vivienda</th>
      <th style="width:8.5cm;text-align:center">Fotografía</th>
    </tr>
  </thead>
  <tbody>
    ${filasHtml}
  </tbody>
</table>`;

    const html = htmlDoc(`Informe JACC - ${nombre || ''}`, body);
    const nombreArchivo = `INFORME_JACC_${(nombre || 'SIN_NOMBRE').split(' ')[0]}_${new Date().toISOString().slice(0, 10)}.html`;
    guardarHtml(carpeta, nombreArchivo, html);

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// SERVIR REACT
const buildPath = path.join(__dirname, 'build');
if (!fs.existsSync(buildPath)) {
  try {
    console.log('Build React no encontrado. Generando build antes de iniciar...');
    execFileSync(process.execPath, [require.resolve('react-scripts/bin/react-scripts.js'), 'build'], {
      cwd: __dirname,
      stdio: 'inherit',
      env: { ...process.env, REACT_APP_DEMO_MODE: process.env.REACT_APP_DEMO_MODE || 'false' }
    });
  } catch (e) {
    console.error('No se pudo generar build React:', e.message);
  }
}
if (fs.existsSync(buildPath)) {
  app.use(express.static(buildPath));
  app.use(function(req, res) {
    res.sendFile(path.join(buildPath, 'index.html'));
  });
}

const PORT = process.env.PORT || 3001;
const os = require('os');
const interfaces = os.networkInterfaces();
let ip = 'localhost';
for (const name of Object.keys(interfaces)) {
  for (const iface of interfaces[name]) {
    if (iface.family === 'IPv4' && !iface.internal) {
      ip = iface.address;
    }
  }
}

app.listen(PORT, '0.0.0.0', () => {
  console.log('Servidor SERVIU corriendo en puerto ' + PORT);
  console.log('Base de datos: ' + (pgPool ? 'PostgreSQL Render' : 'serviu.db local'));
  console.log('Acceso en red: http://' + ip + ':' + PORT);
  if (process.env.RUN_DOC_MIGRATIONS_ON_STARTUP === 'true') {
    // Migraciones pesadas: ejecutar solo bajo demanda para no saturar Render/PostgreSQL.
    setTimeout(() => migrarArchivosGitAPG().catch(e => console.warn('[migrar-git startup]', e.message)), 3000);
    setTimeout(() => migrarArchivosSuapabaseAPG().catch(e => console.warn('[migrar-supa startup]', e.message)), 8000);
  }
});
