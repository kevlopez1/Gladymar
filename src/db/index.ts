/**
 * Persistencia de solicitudes (leads/reclamos/seguimientos) en Postgres.
 *
 * Reemplaza el almacén en memoria de admin/data.ts: antes, cada redeploy
 * borraba todo lo acumulado (pasó con un lead real el 9/7/2026). Ahora vive
 * en una base de datos real que sobrevive a los despliegues.
 *
 * Si DATABASE_URL no está configurada o la conexión falla, las funciones
 * devuelven null/no hacen nada, para que el caller use el respaldo en
 * memoria en vez de romper el panel de administradores.
 */
import { Pool } from "pg";
import { config } from "../config.js";

let pool: Pool | null = null;
let initPromise: Promise<void> | null = null;

function getPool(): Pool | null {
  if (!config.database.url) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: config.database.url,
      max: 5,
      // Sin estos topes, una consulta que no responde deja el `await` colgado
      // para siempre y el proceso que la esperaba (ej. el chequeo de avisos de
      // pedido) queda mudo e inerte, sin error ni reintento.
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
      query_timeout: 15_000,
    });
    pool.on("error", (err) => console.error("Error inesperado en el pool de Postgres:", err));
  }
  return pool;
}

async function crearTabla(): Promise<void> {
  const p = getPool();
  if (!p) return;
  await p.query(`
    CREATE TABLE IF NOT EXISTS solicitudes (
      id SERIAL PRIMARY KEY,
      tipo TEXT NOT NULL,
      prioridad TEXT NOT NULL,
      nombre TEXT,
      ciudad TEXT,
      telefono TEXT,
      detalle TEXT NOT NULL,
      fecha TEXT NOT NULL,
      creado_en BIGINT NOT NULL
    );
  `);
  await p.query(`CREATE INDEX IF NOT EXISTS solicitudes_creado_en_idx ON solicitudes (creado_en DESC);`);

  // Reparto de leads: turno por sucursal y asignación pegada al cliente.
  // Contadores de documentos que no se pueden repetir entre reinicios.
  await p.query(`
    CREATE TABLE IF NOT EXISTS contadores (
      clave TEXT PRIMARY KEY,
      valor INTEGER NOT NULL
    );
  `);
  await p.query(`
    CREATE TABLE IF NOT EXISTS reparto_turno (
      sucursal TEXT PRIMARY KEY,
      ultimo INTEGER NOT NULL DEFAULT 0
    );
  `);
  await p.query(`
    CREATE TABLE IF NOT EXISTS asignacion_asesor (
      cliente TEXT PRIMARY KEY,
      asesor_nombre TEXT NOT NULL,
      asesor_telefono TEXT NOT NULL,
      sucursal TEXT NOT NULL,
      creado_en BIGINT NOT NULL
    );
  `);
  // Clave compuesta (factura, telefono): una factura puede tener dos números de
  // contacto y a ambos hay que avisarles, sin que el aviso a uno marque como
  // "ya notificado" al otro.
  await p.query(`
    CREATE TABLE IF NOT EXISTS pedido_estados (
      factura TEXT NOT NULL,
      telefono TEXT NOT NULL,
      estado TEXT NOT NULL,
      actualizado_en BIGINT NOT NULL,
      PRIMARY KEY (factura, telefono)
    );
  `);
  // Registro de conversaciones. Existe porque el registro en Google Sheets
  // depende de un Apps Script externo que puede caerse (pasó: 34 fallos 401 en
  // un día, con esas conversaciones perdidas para siempre). Acá no se pierden.
  await p.query(`
    CREATE TABLE IF NOT EXISTS conversaciones (
      id SERIAL PRIMARY KEY,
      fecha TEXT NOT NULL,
      telefono TEXT NOT NULL,
      nombre TEXT,
      ciudad TEXT,
      mensaje TEXT NOT NULL,
      respuesta TEXT NOT NULL,
      tipo_solicitud TEXT,
      prioridad TEXT,
      detalle TEXT,
      escalado BOOLEAN NOT NULL DEFAULT FALSE,
      creado_en BIGINT NOT NULL
    );
  `);
  await p.query(`CREATE INDEX IF NOT EXISTS conversaciones_creado_en_idx ON conversaciones (creado_en DESC);`);
  // Guarda de idempotencia de los avisos al cliente.
  //
  // POR QUÉ NO ALCANZA pedido_estados: esa tabla guarda el ÚLTIMO estado
  // avisado por (factura, telefono). Sirve para el flujo que lee la hoja, pero
  // no para una cola con reintentos: si el bot manda, Meta acepta, y el acuse
  // de vuelta al emisor se pierde por red, la fila vuelve a la cola y se manda
  // otra vez. El cliente recibe dos mensajes y Gladymar los paga dos veces.
  //
  // La clave incluye el ESTADO, no solo factura y teléfono: un pedido que
  // vuelve de "despachado" a "preparado" tiene que poder avisar de nuevo.
  //
  // Se reserva ANTES de llamar a Meta, no después. Reservar después deja la
  // ventana abierta justo donde está la llamada de red.
  await p.query(`
    CREATE TABLE IF NOT EXISTS avisos_enviados (
      clave_idem TEXT PRIMARY KEY,
      wamid TEXT,
      enviado_en BIGINT NOT NULL
    );
  `);
  // cola_id: qué fila de la cola del CRM originó este envío. Sirve para el
  // camino de vuelta: cuando Meta avisa MINUTOS DESPUÉS que el mensaje no se
  // entregó, el acuse solo trae el wamid, y sin esta columna no habría forma de
  // decirle al CRM en qué aviso anotar el motivo. Se agrega aparte porque la
  // tabla ya existe en producción.
  await p.query(`ALTER TABLE avisos_enviados ADD COLUMN IF NOT EXISTS cola_id TEXT;`);

  // Las fechas de uso_tokens se guardaban como "d/m/aaaa" y la columna es TEXT,
  // así que ordenaban alfabéticamente: "9/9/2026" antes que "17/9/2026". Se
  // pasan a ISO una sola vez. No puede haber choque de claves porque un día
  // existe en un formato o en el otro, nunca en los dos.
  try {
    await p.query(
      `UPDATE uso_tokens
          SET fecha = to_char(to_date(fecha, 'FMDD/FMMM/YYYY'), 'YYYY-MM-DD')
        WHERE fecha LIKE '%/%'`,
    );
  } catch (err) {
    // Una fila con una fecha ilegible no puede impedir que arranque el bot.
    console.error("No se pudieron migrar las fechas de uso_tokens a ISO:", err);
  }
  await p.query(`CREATE INDEX IF NOT EXISTS avisos_enviados_wamid ON avisos_enviados (wamid);`);

  // Consumo de tokens por día (zona Bolivia). Hasta ahora el gasto solo se
  // podía estimar; con esto se mide. Se separa lo escrito en caché de lo leído
  // porque cuestan distinto (leer de caché sale ~10 veces más barato).
  await p.query(`
    CREATE TABLE IF NOT EXISTS uso_tokens (
      fecha TEXT PRIMARY KEY,
      llamadas BIGINT NOT NULL DEFAULT 0,
      entrada BIGINT NOT NULL DEFAULT 0,
      salida BIGINT NOT NULL DEFAULT 0,
      cache_escrito BIGINT NOT NULL DEFAULT 0,
      cache_leido BIGINT NOT NULL DEFAULT 0
    );
  `);

  // Qué pasó con cada lead DESPUÉS de derivarlo.
  //
  // Hasta acá el bot entregaba el lead y se olvidaba: la tabla `solicitudes`
  // ni siquiera guarda a qué asesor fue. Así nadie puede contestar "de los 40
  // leads de la semana, ¿cuántos se cerraron?", que es la pregunta que hace
  // Gerencia. Acá se guarda la derivación y se le pregunta al asesor cómo le
  // fue, y su respuesta mueve la etapa en el CRM.
  await p.query(`
    CREATE TABLE IF NOT EXISTS seguimiento_asesor (
      id SERIAL PRIMARY KEY,
      cliente_telefono TEXT NOT NULL,
      cliente_nombre TEXT,
      asesor_telefono TEXT NOT NULL,
      asesor_nombre TEXT,
      ciudad TEXT,
      tipo TEXT,
      detalle TEXT,
      derivado_en BIGINT NOT NULL,
      preguntas INT NOT NULL DEFAULT 0,
      preguntado_en BIGINT,
      resultado TEXT,
      respondido_en BIGINT
    );
  `);
  // Un mismo cliente puede volver y generar otro lead; lo que no se repite es
  // el par cliente+asesor mientras el anterior siga sin respuesta.
  await p.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS seguimiento_abierto_idx
       ON seguimiento_asesor (cliente_telefono, asesor_telefono)
     WHERE resultado IS NULL;`,
  );
  await p.query(
    `CREATE INDEX IF NOT EXISTS seguimiento_pendiente_idx
       ON seguimiento_asesor (derivado_en) WHERE resultado IS NULL;`,
  );
}

/** Asegura que la tabla exista antes de la primera consulta (idempotente, con reintento si falló). */
function tablaLista(): Promise<void> {
  if (!initPromise) {
    initPromise = crearTabla().catch((err) => {
      initPromise = null; // reintentar en la próxima llamada
      throw err;
    });
  }
  return initPromise;
}

export interface SolicitudRow {
  tipo: string;
  prioridad: string;
  nombre?: string;
  ciudad?: string;
  telefono?: string;
  detalle: string;
  fecha: string;
  creadoEn: number;
}

export const dbHabilitada = (): boolean => Boolean(config.database.url);

/**
 * Inserta una solicitud. Nunca lanza: un fallo de persistencia no debe
 * interrumpir la atención al cliente (el registro en memoria sigue andando).
 */
export async function insertarSolicitud(r: SolicitudRow): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await tablaLista();
    await p.query(
      `INSERT INTO solicitudes (tipo, prioridad, nombre, ciudad, telefono, detalle, fecha, creado_en)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [r.tipo, r.prioridad, r.nombre ?? null, r.ciudad ?? null, r.telefono ?? null, r.detalle, r.fecha, r.creadoEn],
    );
  } catch (err) {
    console.error("No se pudo guardar la solicitud en Postgres:", err);
  }
}

/** Devuelve todas las solicitudes guardadas (más recientes primero), o null si la BD no está disponible. */
export async function obtenerSolicitudes(): Promise<SolicitudRow[] | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const res = await p.query<{
      tipo: string;
      prioridad: string;
      nombre: string | null;
      ciudad: string | null;
      telefono: string | null;
      detalle: string;
      fecha: string;
      creado_en: string;
    }>(
      `SELECT tipo, prioridad, nombre, ciudad, telefono, detalle, fecha, creado_en
       FROM solicitudes ORDER BY creado_en DESC LIMIT 2000`,
    );
    return res.rows.map((row) => ({
      tipo: row.tipo,
      prioridad: row.prioridad,
      nombre: row.nombre ?? undefined,
      ciudad: row.ciudad ?? undefined,
      telefono: row.telefono ?? undefined,
      detalle: row.detalle,
      fecha: row.fecha,
      creadoEn: Number(row.creado_en),
    }));
  } catch (err) {
    console.error("No se pudieron leer las solicitudes desde Postgres:", err);
    return null;
  }
}

export interface ConversacionRow {
  fecha: string;
  telefono: string;
  nombre?: string;
  ciudad?: string;
  mensaje: string;
  respuesta: string;
  tipo_solicitud?: string;
  prioridad?: string;
  detalle?: string;
  escalado: boolean;
}

/**
 * Guarda una conversación. Nunca lanza: un fallo de registro no debe
 * interrumpir la atención al cliente.
 */
export async function insertarConversacion(c: ConversacionRow): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await tablaLista();
    await p.query(
      `INSERT INTO conversaciones
         (fecha, telefono, nombre, ciudad, mensaje, respuesta, tipo_solicitud, prioridad, detalle, escalado, creado_en)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        c.fecha,
        c.telefono,
        c.nombre ?? null,
        c.ciudad ?? null,
        c.mensaje,
        c.respuesta,
        c.tipo_solicitud ?? null,
        c.prioridad ?? null,
        c.detalle ?? null,
        c.escalado,
        Date.now(),
      ],
    );
  } catch (err) {
    console.error("No se pudo guardar la conversación en Postgres:", err);
  }
}

/** Conversaciones guardadas, más recientes primero. Null si la BD no responde. */
export async function obtenerConversaciones(limite = 5000): Promise<(ConversacionRow & { creadoEn: number })[] | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const res = await p.query<{
      fecha: string; telefono: string; nombre: string | null; ciudad: string | null;
      mensaje: string; respuesta: string; tipo_solicitud: string | null;
      prioridad: string | null; detalle: string | null; escalado: boolean; creado_en: string;
    }>(
      `SELECT fecha, telefono, nombre, ciudad, mensaje, respuesta, tipo_solicitud, prioridad, detalle, escalado, creado_en
       FROM conversaciones ORDER BY creado_en DESC LIMIT $1`,
      [limite],
    );
    return res.rows.map((r) => ({
      fecha: r.fecha,
      telefono: r.telefono,
      nombre: r.nombre ?? undefined,
      ciudad: r.ciudad ?? undefined,
      mensaje: r.mensaje,
      respuesta: r.respuesta,
      tipo_solicitud: r.tipo_solicitud ?? undefined,
      prioridad: r.prioridad ?? undefined,
      detalle: r.detalle ?? undefined,
      escalado: r.escalado,
      creadoEn: Number(r.creado_en),
    }));
  } catch (err) {
    console.error("No se pudieron leer las conversaciones desde Postgres:", err);
    return null;
  }
}

/**
 * Estados ya notificados, por factura (una sola consulta, no N).
 *
 * IMPORTANTE: devuelve `null` cuando la BD no está disponible, para poder
 * distinguirlo de "no hay ninguno notificado todavía" (Map vacío). Sin esa
 * distinción, una caída de Postgres haría que se reenvíen los avisos a TODOS
 * los clientes en cada chequeo (spam + costo por plantilla de Meta).
 */
export async function obtenerEstadosPedidos(): Promise<Map<string, string> | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const res = await p.query<{ factura: string; telefono: string; estado: string }>(
      `SELECT factura, telefono, estado FROM pedido_estados`,
    );
    return new Map(res.rows.map((r) => [claveEstadoPedido(r.factura, r.telefono), r.estado]));
  } catch (err) {
    console.error("No se pudieron leer los estados de pedidos desde Postgres:", err);
    return null;
  }
}

/** Clave del mapa de estados ya notificados. */
export function claveEstadoPedido(factura: string, telefono: string): string {
  return `${factura}|${telefono}`;
}

/** Guarda el último estado notificado a un teléfono para una factura. Nunca lanza. */
export async function guardarEstadoPedido(factura: string, telefono: string, estado: string): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await tablaLista();
    await p.query(
      `INSERT INTO pedido_estados (factura, telefono, estado, actualizado_en) VALUES ($1, $2, $3, $4)
       ON CONFLICT (factura, telefono) DO UPDATE SET estado = EXCLUDED.estado, actualizado_en = EXCLUDED.actualizado_en`,
      [factura, telefono, estado, Date.now()],
    );
  } catch (err) {
    console.error("No se pudo guardar el estado del pedido en Postgres:", err);
  }
}

export interface UsoDia {
  fecha: string;
  llamadas: number;
  entrada: number;
  salida: number;
  cacheEscrito: number;
  cacheLeido: number;
}

/**
 * Suma el consumo de una llamada al día en curso. Nunca lanza: medir el gasto
 * jamás debe tumbar la atención al cliente.
 */
export async function acumularUso(fecha: string, u: Omit<UsoDia, "fecha" | "llamadas">): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await tablaLista();
    await p.query(
      `INSERT INTO uso_tokens (fecha, llamadas, entrada, salida, cache_escrito, cache_leido)
       VALUES ($1, 1, $2, $3, $4, $5)
       ON CONFLICT (fecha) DO UPDATE SET
         llamadas      = uso_tokens.llamadas + 1,
         entrada       = uso_tokens.entrada + EXCLUDED.entrada,
         salida        = uso_tokens.salida + EXCLUDED.salida,
         cache_escrito = uso_tokens.cache_escrito + EXCLUDED.cache_escrito,
         cache_leido   = uso_tokens.cache_leido + EXCLUDED.cache_leido`,
      [fecha, u.entrada, u.salida, u.cacheEscrito, u.cacheLeido],
    );
  } catch (err) {
    console.error("No se pudo registrar el uso de tokens en Postgres:", err);
  }
}

/** Consumo diario, del más reciente al más viejo. `null` si la BD no responde. */
export async function obtenerUso(dias = 60): Promise<UsoDia[] | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const res = await p.query<{
      fecha: string;
      llamadas: string;
      entrada: string;
      salida: string;
      cache_escrito: string;
      cache_leido: string;
      // ORDER BY sobre la fecha ISO: alfabético y cronológico coinciden. Con el
      // formato viejo (d/m/aaaa) no coincidían, así que el LIMIT se quedaba con
      // los días alfabéticamente más altos y no con los más recientes: pasados
      // los 60 días, los totales habrían dejado de contar lo último sin que
      // nada fallara.
    }>(`SELECT * FROM uso_tokens ORDER BY fecha DESC LIMIT $1`, [dias]);
    return res.rows.map((r) => ({
      fecha: r.fecha,
      llamadas: Number(r.llamadas),
      entrada: Number(r.entrada),
      salida: Number(r.salida),
      cacheEscrito: Number(r.cache_escrito),
      cacheLeido: Number(r.cache_leido),
    }));
  } catch (err) {
    console.error("No se pudo leer el uso de tokens desde Postgres:", err);
    return null;
  }
}


/**
 * Reserva la clave de un aviso ANTES de mandarlo.
 *
 * Devuelve true si la reserva es nuestra (hay que mandar) y false si ya estaba
 * tomada (ya se mandó, no se repite). El INSERT ... ON CONFLICT DO NOTHING es
 * atómico, así que dos procesos que reclamen la misma fila a la vez no pueden
 * mandar los dos.
 *
 * Ante un fallo de base devuelve FALSE, o sea NO manda. Es deliberado: sin
 * poder registrar el envío, mandar es arriesgarse a duplicar, y un aviso que
 * no sale se recupera en el próximo ciclo. Un aviso duplicado no se recupera.
 */
export async function reservarAviso(claveIdem: string): Promise<boolean> {
  const p = getPool();
  if (!p) return false;
  try {
    await tablaLista();
    const res = await p.query(
      `INSERT INTO avisos_enviados (clave_idem, enviado_en) VALUES ($1, $2)
       ON CONFLICT (clave_idem) DO NOTHING`,
      [claveIdem, Date.now()],
    );
    return (res.rowCount ?? 0) > 0;
  } catch (err) {
    console.error("No se pudo reservar el aviso en Postgres:", err);
    return false;
  }
}

/**
 * Guarda el wamid del aviso ya mandado, para poder cruzarlo con el acuse.
 *
 * colaId es opcional y solo lo trae lo que salió por la cola del CRM: es el
 * hilo que permite volver a esa fila cuando el fallo de entrega llega tarde.
 */
export async function confirmarAviso(
  claveIdem: string,
  wamid: string | null,
  colaId?: string,
): Promise<void> {
  const p = getPool();
  if (!p || !wamid) return;
  try {
    await tablaLista();
    await p.query(`UPDATE avisos_enviados SET wamid = $2, cola_id = COALESCE($3, cola_id) WHERE clave_idem = $1`, [
      claveIdem,
      wamid,
      colaId ?? null,
    ]);
  } catch (err) {
    console.error("No se pudo guardar el wamid del aviso:", err);
  }
}

/**
 * Busca de qué fila de la cola salió el mensaje con este wamid.
 *
 * Devuelve null si el mensaje no salió por la cola (ej. los avisos que el bot
 * manda leyendo la hoja de despacho): esos no tienen fila que anotar.
 */
export async function colaIdPorWamid(wamid: string): Promise<string | null> {
  const p = getPool();
  if (!p || !wamid) return null;
  try {
    await tablaLista();
    const res = await p.query<{ cola_id: string | null }>(
      `SELECT cola_id FROM avisos_enviados WHERE wamid = $1 LIMIT 1`,
      [wamid],
    );
    return res.rows[0]?.cola_id ?? null;
  } catch (err) {
    console.error("No se pudo buscar el aviso por wamid:", err);
    return null;
  }
}

/**
 * ¿La clave de este aviso ya está reservada, o sea el aviso ya salió?
 *
 * Lo usa el vigilante de la cola: si encolamos un aviso hace rato y su clave
 * sigue libre, nadie lo mandó. Ante un fallo de base devuelve TRUE (="ya
 * salió"), que es el lado prudente: el vigilante se calla en vez de mandar un
 * aviso que quizá ya se mandó.
 */
export async function avisoYaTomado(claveIdem: string): Promise<boolean> {
  const p = getPool();
  if (!p) return true;
  try {
    await tablaLista();
    const res = await p.query(`SELECT 1 FROM avisos_enviados WHERE clave_idem = $1`, [claveIdem]);
    return (res.rowCount ?? 0) > 0;
  } catch (err) {
    console.error("No se pudo verificar si el aviso ya estaba tomado:", err);
    return true;
  }
}

/**
 * Libera la reserva cuando el envío falló de verdad (Meta lo rechazó).
 *
 * Solo para fallos del ENVÍO. Si Meta aceptó y después no se entregó, la
 * reserva se mantiene: el mensaje salió y volver a mandarlo se cobra igual.
 */
export async function liberarAviso(claveIdem: string): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await tablaLista();
    await p.query(`DELETE FROM avisos_enviados WHERE clave_idem = $1`, [claveIdem]);
  } catch (err) {
    console.error("No se pudo liberar la reserva del aviso:", err);
  }
}

// ── Seguimiento de lo que pasó con cada lead derivado ───────────────────────

export interface SeguimientoRow {
  id: number;
  clienteTelefono: string;
  clienteNombre?: string;
  asesorTelefono: string;
  asesorNombre?: string;
  ciudad?: string;
  tipo?: string;
  detalle?: string;
  derivadoEn: number;
  preguntas: number;
}

/**
 * Anota que un lead se derivó. No pisa una derivación abierta del mismo par
 * cliente+asesor: si el cliente vuelve a escribir antes de que el asesor
 * conteste, sigue siendo el mismo seguimiento y repreguntar sería ruido.
 */
export async function registrarDerivacion(r: {
  clienteTelefono: string;
  clienteNombre?: string;
  asesorTelefono: string;
  asesorNombre?: string;
  ciudad?: string;
  tipo?: string;
  detalle?: string;
}): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await tablaLista();
    await p.query(
      `INSERT INTO seguimiento_asesor
         (cliente_telefono, cliente_nombre, asesor_telefono, asesor_nombre, ciudad, tipo, detalle, derivado_en)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT DO NOTHING`,
      [
        r.clienteTelefono,
        r.clienteNombre ?? null,
        r.asesorTelefono,
        r.asesorNombre ?? null,
        r.ciudad ?? null,
        r.tipo ?? null,
        r.detalle ?? null,
        Date.now(),
      ],
    );
  } catch (err) {
    console.error("No se pudo registrar la derivación para seguimiento:", err);
  }
}

/**
 * Derivaciones sin resultado a las que ya les toca una pregunta.
 *
 * `horasMinimas` es cuánto se espera desde la derivación (o desde la última
 * pregunta) antes de volver a molestar al asesor.
 */
export async function seguimientosPendientes(
  horasMinimas: number,
  maxPreguntas: number,
  limite = 20,
): Promise<SeguimientoRow[]> {
  const p = getPool();
  if (!p) return [];
  try {
    await tablaLista();
    const corte = Date.now() - horasMinimas * 3600_000;
    const { rows } = await p.query(
      `SELECT id, cliente_telefono, cliente_nombre, asesor_telefono, asesor_nombre,
              ciudad, tipo, detalle, derivado_en, preguntas
         FROM seguimiento_asesor
        WHERE resultado IS NULL
          AND preguntas < $2
          AND COALESCE(preguntado_en, derivado_en) <= $1
        ORDER BY derivado_en ASC
        LIMIT $3`,
      [corte, maxPreguntas, limite],
    );
    return rows.map((r: Record<string, unknown>) => ({
      id: Number(r.id),
      clienteTelefono: String(r.cliente_telefono),
      clienteNombre: (r.cliente_nombre as string) ?? undefined,
      asesorTelefono: String(r.asesor_telefono),
      asesorNombre: (r.asesor_nombre as string) ?? undefined,
      ciudad: (r.ciudad as string) ?? undefined,
      tipo: (r.tipo as string) ?? undefined,
      detalle: (r.detalle as string) ?? undefined,
      derivadoEn: Number(r.derivado_en),
      preguntas: Number(r.preguntas),
    }));
  } catch (err) {
    console.error("No se pudieron leer los seguimientos pendientes:", err);
    return [];
  }
}

/** Marca que ya se le preguntó (suma un intento). */
export async function marcarPreguntado(id: number): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(
      `UPDATE seguimiento_asesor SET preguntas = preguntas + 1, preguntado_en = $2 WHERE id = $1`,
      [id, Date.now()],
    );
  } catch (err) {
    console.error("No se pudo marcar el seguimiento como preguntado:", err);
  }
}

/** El seguimiento abierto más reciente de un asesor, para saber a qué contesta. */
export async function seguimientoAbiertoDe(asesorTelefono: string): Promise<SeguimientoRow | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const { rows } = await p.query(
      `SELECT id, cliente_telefono, cliente_nombre, asesor_telefono, asesor_nombre,
              ciudad, tipo, detalle, derivado_en, preguntas
         FROM seguimiento_asesor
        WHERE asesor_telefono = $1 AND resultado IS NULL AND preguntado_en IS NOT NULL
        ORDER BY preguntado_en DESC
        LIMIT 1`,
      [asesorTelefono],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: Number(r.id),
      clienteTelefono: String(r.cliente_telefono),
      clienteNombre: (r.cliente_nombre as string) ?? undefined,
      asesorTelefono: String(r.asesor_telefono),
      asesorNombre: (r.asesor_nombre as string) ?? undefined,
      ciudad: (r.ciudad as string) ?? undefined,
      tipo: (r.tipo as string) ?? undefined,
      detalle: (r.detalle as string) ?? undefined,
      derivadoEn: Number(r.derivado_en),
      preguntas: Number(r.preguntas),
    };
  } catch (err) {
    console.error("No se pudo leer el seguimiento abierto del asesor:", err);
    return null;
  }
}

/** Guarda lo que contestó el asesor. */
export async function registrarResultado(id: number, resultado: string): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(`UPDATE seguimiento_asesor SET resultado = $2, respondido_en = $3 WHERE id = $1`, [
      id,
      resultado,
      Date.now(),
    ]);
  } catch (err) {
    console.error("No se pudo registrar el resultado del seguimiento:", err);
  }
}

/** Resumen de resultados para el reporte de Gerencia. */
export async function resumenSeguimientos(dias = 30): Promise<Record<string, number> | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const { rows } = await p.query(
      `SELECT COALESCE(resultado, 'sin respuesta') AS r, COUNT(*)::int AS n
         FROM seguimiento_asesor
        WHERE derivado_en >= $1
        GROUP BY 1`,
      [Date.now() - dias * 86_400_000],
    );
    const out: Record<string, number> = {};
    for (const row of rows) out[String(row.r)] = Number(row.n);
    return out;
  } catch (err) {
    console.error("No se pudo resumir los seguimientos:", err);
    return null;
  }
}

/**
 * Cuántos clientes distintos escribieron, y de cuántos sabemos la ciudad.
 *
 * Lo pidió Prime para cuadrar su base con la nuestra: ellos no pueden consultar
 * esta Postgres y los logs solo dejan rastro de los envíos con etapa, que son
 * una fracción. Se cuenta sobre `conversaciones`, que es donde queda TODO el
 * que escribió, no solo el que llegó a pedir algo.
 */
export async function resumenLeads(dias = 7): Promise<{
  dias: number;
  clientesUnicos: number;
  conCiudad: number;
  sinCiudad: number;
  porCanal: Record<string, number>;
  porCiudad: Record<string, number>;
} | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const desde = Date.now() - dias * 86_400_000;
    // Una ciudad por cliente: la primera que se le detectó. Un MAX sobre un
    // texto alcanza — lo que importa es "¿sabemos de dónde es?", no cuál de
    // dos ciudades quedó registrada primero.
    const { rows } = await p.query(
      `SELECT telefono, MAX(ciudad) AS ciudad
         FROM conversaciones
        WHERE creado_en >= $1 AND telefono <> ''
        GROUP BY telefono`,
      [desde],
    );

    const porCanal: Record<string, number> = {};
    const porCiudad: Record<string, number> = {};
    let conCiudad = 0;
    for (const r of rows) {
      const id = String(r.telefono);
      const i = id.indexOf(":");
      const canal = i > 0 ? id.slice(0, i) : "whatsapp";
      porCanal[canal] = (porCanal[canal] || 0) + 1;
      const ciudad = String(r.ciudad ?? "").trim();
      if (ciudad) {
        conCiudad++;
        porCiudad[ciudad] = (porCiudad[ciudad] || 0) + 1;
      }
    }
    return {
      dias,
      clientesUnicos: rows.length,
      conCiudad,
      sinCiudad: rows.length - conCiudad,
      porCanal,
      porCiudad: Object.fromEntries(Object.entries(porCiudad).sort((a, b) => b[1] - a[1])),
    };
  } catch (err) {
    console.error("No se pudo resumir los leads:", err);
    return null;
  }
}

/**
 * Reparto de leads por turnos dentro de una sucursal.
 *
 * Devuelve un número que crece de uno en uno por sucursal. El turno se calcula
 * en la base y no en memoria a propósito: el proceso se reinicia seguido, y un
 * contador en memoria volvería siempre al primer asesor de la lista. El primero
 * de cada sucursal se llevaría casi todo y el reparto sería de mentira.
 *
 * El INSERT ... ON CONFLICT ... RETURNING hace el incremento y la lectura en
 * una sola sentencia: dos leads simultáneos de la misma sucursal no pueden
 * llevarse el mismo turno.
 */
export async function siguienteTurno(sucursal: string): Promise<number | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const { rows } = await p.query(
      `INSERT INTO reparto_turno (sucursal, ultimo) VALUES ($1, 0)
         ON CONFLICT (sucursal) DO UPDATE SET ultimo = reparto_turno.ultimo + 1
       RETURNING ultimo`,
      [sucursal],
    );
    return Number(rows[0]?.ultimo ?? 0);
  } catch (err) {
    console.error(`No se pudo pedir turno para ${sucursal}:`, err);
    return null;
  }
}

export interface AsignacionRow {
  asesorNombre: string;
  asesorTelefono: string;
  sucursal: string;
}

/**
 * El asesor que ya tiene asignado este cliente, si tiene alguno.
 *
 * La asignación se PEGA al cliente: sin esto, cada mensaje suyo sacaría un
 * turno nuevo y su segundo mensaje le llegaría a otro asesor. Para el cliente
 * eso es que lo atiendan tres personas distintas sin que ninguna sepa lo que
 * dijo antes; para el asesor, un lead que se le escapa de la cartera solo.
 */
export async function asignacionDe(cliente: string): Promise<AsignacionRow | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const { rows } = await p.query(
      `SELECT asesor_nombre, asesor_telefono, sucursal FROM asignacion_asesor WHERE cliente = $1`,
      [cliente],
    );
    const r = rows[0];
    return r
      ? { asesorNombre: String(r.asesor_nombre), asesorTelefono: String(r.asesor_telefono), sucursal: String(r.sucursal) }
      : null;
  } catch (err) {
    console.error("No se pudo leer la asignación:", err);
    return null;
  }
}

/** Deja asentado a qué asesor le quedó este cliente. El primero gana. */
export async function guardarAsignacion(cliente: string, a: AsignacionRow): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await tablaLista();
    await p.query(
      `INSERT INTO asignacion_asesor (cliente, asesor_nombre, asesor_telefono, sucursal, creado_en)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (cliente) DO NOTHING`,
      [cliente, a.asesorNombre, a.asesorTelefono, a.sucursal, Date.now()],
    );
  } catch (err) {
    console.error("No se pudo guardar la asignación:", err);
  }
}

/**
 * El próximo número de cotización, que NO se repite entre reinicios.
 *
 * Antes el contador vivía en memoria (`let seq = 1000`) y volvía a 1000 cada
 * vez que el proceso arrancaba. Como el servicio se reinicia seguido, dos
 * cotizaciones distintas podían salir con el MISMO número, cada una en un PDF
 * con el logo de la empresa. Un número de documento repetido no es un detalle
 * estético: es dos clientes con "la cotización COT-2026-1007" y nadie sabiendo
 * cuál es cuál.
 *
 * Arranca en 1100 y no en 1026 (el último que vimos en los logs) a propósito:
 * no sabemos con certeza cuál fue el máximo ya emitido, porque el contador
 * viejo se reiniciaba. Un hueco en la numeración no le hace daño a nadie; un
 * número repetido sí.
 */
export async function siguienteNumeroCotizacion(): Promise<number | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const { rows } = await p.query(
      `INSERT INTO contadores (clave, valor) VALUES ('cotizacion', 1100)
         ON CONFLICT (clave) DO UPDATE SET valor = contadores.valor + 1
       RETURNING valor`,
    );
    return Number(rows[0]?.valor ?? 0) || null;
  } catch (err) {
    console.error("No se pudo pedir el número de cotización:", err);
    return null;
  }
}

export interface ResultadoRegistrado {
  clienteTelefono: string;
  clienteNombre?: string;
  ciudad?: string;
  asesorNombre?: string;
  resultado: string;
  respondidoEn: number;
}

/**
 * Los resultados que los asesores YA respondieron, para poder reenviarlos.
 *
 * Existe por un error concreto: el guard de crm.send descartaba los envíos que
 * solo traían etapa, así que dos respuestas reales de asesores —Ma. René el
 * 09/10 y Thalía el 12/10— nunca llegaron al CRM. El bot las tenía guardadas
 * todo el tiempo: lo que falló fue el envío, no el registro.
 *
 * Dejarlas como "dato conocido" significa dos fichas con la etapa equivocada
 * en el CRM para siempre. Teniendo el dato acá, reenviarlo es barato.
 */
export async function resultadosRegistrados(dias = 60): Promise<ResultadoRegistrado[] | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const { rows } = await p.query(
      `SELECT cliente_telefono, cliente_nombre, ciudad, asesor_nombre, resultado, respondido_en
         FROM seguimiento_asesor
        WHERE resultado IS NOT NULL AND respondido_en >= $1
        ORDER BY respondido_en`,
      [Date.now() - dias * 86_400_000],
    );
    return rows.map((r) => ({
      clienteTelefono: String(r.cliente_telefono),
      clienteNombre: r.cliente_nombre ? String(r.cliente_nombre) : undefined,
      ciudad: r.ciudad ? String(r.ciudad) : undefined,
      asesorNombre: r.asesor_nombre ? String(r.asesor_nombre) : undefined,
      resultado: String(r.resultado),
      respondidoEn: Number(r.respondido_en),
    }));
  } catch (err) {
    console.error("No se pudieron leer los resultados registrados:", err);
    return null;
  }
}

/**
 * Marca que algo ya se hizo UNA vez, y dice si era la primera.
 *
 * Devuelve true solo la primera vez que se llama con esa clave. Existe para
 * las órdenes de una sola vez que se dan por variable de entorno: la variable
 * queda puesta, el proceso se reinicia seguido, y sin esto la orden se
 * ejecutaría en cada arranque. Es exactamente lo que le pasaba al reporte
 * diario, que salía de nuevo cada vez que el servicio levantaba.
 */
export async function primeraVez(clave: string): Promise<boolean> {
  const p = getPool();
  if (!p) return false;
  try {
    await tablaLista();
    const { rowCount } = await p.query(
      `INSERT INTO contadores (clave, valor) VALUES ($1, 1) ON CONFLICT (clave) DO NOTHING`,
      [clave],
    );
    return (rowCount ?? 0) > 0;
  } catch (err) {
    console.error(`No se pudo marcar "${clave}" como hecho:`, err);
    return false;
  }
}

/**
 * Borra una marca de "ya hecho".
 *
 * Hace falta porque el candado de las órdenes de una sola vez se toma ANTES de
 * ejecutarlas —para que un cuelgue a mitad de camino no termine en un envío
 * duplicado— y entonces un intento FALLIDO dejaba la marca puesta y bloqueaba
 * el reintento bueno. Pasó con la plantilla dexco_gladymar: el primer intento
 * falló por un problema de formato y el segundo, ya correcto, no salió nunca.
 *
 * Solo se borra cuando la API contestó con un error explícito: ahí sabemos que
 * no se entregó nada. Si fue un timeout o se cortó la red no se toca, porque
 * no se sabe si llegó.
 */
export async function borrarMarca(clave: string): Promise<void> {
  const p = getPool();
  if (!p) return;
  try {
    await p.query(`DELETE FROM contadores WHERE clave = $1`, [clave]);
  } catch (err) {
    console.error(`No se pudo borrar la marca "${clave}":`, err);
  }
}

/**
 * Cuántos clientes distintos le escribieron al bot DESDE SIEMPRE.
 *
 * El `/admin/stats` que ya existía cuenta sobre la planilla de Google, que se
 * fue limpiando y empezó tarde; los logs de Railway se borran a los días. El
 * único registro completo es esta tabla, que guarda cada conversación desde
 * que se encendió el bot.
 *
 * Cuenta por TELÉFONO, no por fila: un cliente que escribió cuarenta veces es
 * un cliente. Los asesores y el panel de administración entran también —
 * escriben al mismo número— así que es el total de interlocutores, no de
 * compradores.
 */
export async function totalClientesHistoricos(): Promise<{
  clientes: number;
  conversaciones: number;
  desde: string | null;
} | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const res = await p.query<{ clientes: string; conversaciones: string; desde: string | null }>(
      `SELECT COUNT(DISTINCT telefono) AS clientes,
              COUNT(*)                 AS conversaciones,
              MIN(fecha)               AS desde
         FROM conversaciones`,
    );
    const f = res.rows[0];
    if (!f) return null;
    return {
      clientes: Number(f.clientes) || 0,
      conversaciones: Number(f.conversaciones) || 0,
      desde: f.desde,
    };
  } catch (err) {
    console.error("No se pudo contar los clientes históricos:", err);
    return null;
  }
}

/** Un cliente ordenado por lo que se le cotizó. */
export interface ClienteGrande {
  /** Últimos 4 dígitos, para identificarlo de un vistazo. */
  telefonoFin: string;
  /** El número completo: Gerencia necesita poder escribirle al cliente grande. */
  telefono: string;
  nombre: string | null;
  /**
   * El nombre de PERFIL de WhatsApp, que lo elige el dueño de la cuenta.
   *
   * Es la mejor pista de si atrás hay una empresa: un particular pone su
   * nombre o un emoji, una empresa pone la razón social. No dice si la cuenta
   * es Business —eso Meta no lo informa por la API— pero sí quién es.
   */
  perfil: string | null;
  ciudad: string | null;
  /** Cuántas solicitudes suyas llevaban un monto. */
  cotizaciones: number;
  /** Suma de los montos cotizados, en Bs. */
  totalBs: number;
  /** La cotización más grande que se le hizo. */
  mayorBs: number;
}

/**
 * Los clientes con más dinero COTIZADO. No es lo mismo que comprado.
 *
 * El bot no sabe quién compró: eso pasa fuera, entre el asesor y el cliente, y
 * la hoja de despachos —la única fuente de ventas que tocamos— lleva vacía
 * desde noviembre. Lo más cercano que existe es cuánto se le cotizó a cada
 * uno, que es intención de compra, no venta.
 *
 * El monto no vive en una columna: está escrito dentro del texto del detalle
 * ("... total Bs 123.456,78"). Se saca con expresión regular y se convierte
 * del formato boliviano (punto de miles, coma decimal) a número.
 *
 * De cada solicitud se toma el monto MAYOR, no la suma: un detalle suele traer
 * el subtotal de cada ítem y después el total, y sumarlos contaría doble.
 */
export async function clientesMasGrandes(limite = 15): Promise<ClienteGrande[] | null> {
  const p = getPool();
  if (!p) return null;
  try {
    await tablaLista();
    const res = await p.query<{
      fin: string; telefono: string; nombre: string | null; perfil: string | null; ciudad: string | null;
      cotizaciones: string; total: string; mayor: string;
    }>(
      `WITH montos AS (
         SELECT id, telefono, nombre, ciudad,
                (regexp_matches(detalle, 'Bs\\s?([0-9][0-9.]*,[0-9]{2})', 'g'))[1] AS crudo
           FROM solicitudes
          WHERE telefono IS NOT NULL AND detalle ~ 'Bs\\s?[0-9]'
       ),
       porSolicitud AS (
         SELECT id, telefono, nombre, ciudad,
                MAX(replace(replace(crudo, '.', ''), ',', '.')::numeric) AS monto
           FROM montos
          GROUP BY id, telefono, nombre, ciudad
       )
       SELECT right(s.telefono, 4)      AS fin,
              s.telefono                AS telefono,
              MAX(s.nombre)             AS nombre,
              MAX(ciudad)               AS ciudad,
              COUNT(*)                  AS cotizaciones,
              SUM(monto)                AS total,
              MAX(monto)                AS mayor,
              -- El nombre de perfil de WhatsApp vive en conversaciones, no acá.
              (SELECT MAX(c.nombre) FROM conversaciones c
                WHERE c.telefono = s.telefono AND c.nombre IS NOT NULL AND c.nombre <> '') AS perfil
         FROM porSolicitud s
        GROUP BY s.telefono
        ORDER BY total DESC
        LIMIT $1`,
      [Math.max(1, Math.min(limite, 100))],
    );
    return res.rows.map((r) => ({
      telefonoFin: r.fin,
      telefono: r.telefono,
      nombre: r.nombre,
      perfil: r.perfil,
      ciudad: r.ciudad,
      cotizaciones: Number(r.cotizaciones) || 0,
      totalBs: Math.round((Number(r.total) || 0) * 100) / 100,
      mayorBs: Math.round((Number(r.mayor) || 0) * 100) / 100,
    }));
  } catch (err) {
    console.error("No se pudieron calcular los clientes más grandes:", err);
    return null;
  }
}
