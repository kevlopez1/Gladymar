/**
 * Lo que Meta cobra por los mensajes de WhatsApp, sacado de Meta.
 *
 * Existe por un pedido de Gerencia (27/11/2026): a Gladymar le llegó un cargo
 * "FACEBK *..." en la tarjeta y Contabilidad necesita imputarlo a un centro de
 * costos, así que hace falta el detalle de qué lo generó. El extracto de la
 * tarjeta trae un total y nada más.
 *
 * El dato sale de `pricing_analytics` de la WABA, que es la misma fuente que
 * muestra WhatsApp Manager: cuántos mensajes se entregaron por día y por
 * categoría de precio (MARKETING, UTILITY, SERVICE, AUTHENTICATION) y cuánto
 * costó cada grupo. Con eso se separa lo que gastó el chatbot atendiendo
 * clientes (SERVICE/UTILITY) de lo que gastó una campaña (MARKETING), que era
 * justamente la duda.
 *
 * NO se usa `conversation_analytics`, que es lo primero que uno encuentra: Meta
 * lo dio de baja el 1/11/2026 junto con el cobro por conversación, y desde esa
 * fecha responde "Invalid parameter". Hoy se cobra por mensaje entregado.
 *
 * OJO: esto NO reemplaza la factura. El comprobante con el número de
 * referencia del cargo lo emite Meta en WhatsApp Manager → Facturación. Esto
 * es el detalle de QUÉ se consumió, para explicar ese total.
 */
import { config } from "../config.js";

export interface GastoPorCategoria {
  categoria: string;
  mensajes: number;
  costoUsd: number;
}

export interface GastoMeta {
  waba: string;
  desde: string;
  hasta: string;
  moneda: "USD";
  totalUsd: number;
  totalMensajes: number;
  porCategoria: GastoPorCategoria[];
  /** Totales por mes. Es lo que pide Contabilidad: un cargo se imputa a un período. */
  porMes: { mes: string; mensajes: number; costoUsd: number; porCategoria: GastoPorCategoria[] }[];
  porDia: { fecha: string; mensajes: number; costoUsd: number }[];
}

/** Un punto de la respuesta de Meta. Solo se declaran los campos que se usan. */
interface PuntoMeta {
  start?: number;
  volume?: number;
  cost?: number;
  pricing_category?: string;
}

const DIA = 86_400;

/** Fecha YYYY-MM-DD en hora de Bolivia, que es como la lee quien pide el reporte. */
function fechaBolivia(epochSegundos: number): string {
  return new Date((epochSegundos - 4 * 3600) * 1000).toISOString().slice(0, 10);
}

/**
 * Pide a Meta el consumo de la WABA entre dos fechas.
 *
 * `dias` es hacia atrás desde hoy. Meta guarda estos datos unos 90 días.
 */
export async function gastoDeMeta(dias = 60): Promise<GastoMeta | { error: string }> {
  const { wabaId, accessToken, apiVersion } = config.whatsapp;
  if (!wabaId || !accessToken) return { error: "Falta WHATSAPP_WABA_ID o el token de WhatsApp." };

  // Meta guarda un año de estos datos desde el 1/12/2025.
  const hasta = Math.floor(Date.now() / 1000);
  const desde = hasta - Math.max(1, Math.min(dias, 365)) * DIA;

  // Sin phone_numbers se incluyen todos los números de la cuenta. La dimensión
  // de categoría es la que permite separar campaña de atención.
  //
  // `fields` va SIN codificar: Meta espera los paréntesis y las comas tal cual
  // (es el `-g` de su propio ejemplo en curl), y son caracteres válidos en una
  // query string. Codificados, responde "Invalid parameter".
  const campos =
    `pricing_analytics.start(${desde}).end(${hasta}).granularity(DAILY)` +
    `.dimensions(PRICING_CATEGORY,PRICING_TYPE).metric_types(COST,VOLUME)`;
  const url =
    `https://graph.facebook.com/${apiVersion}/${wabaId}` +
    `?fields=${campos}&access_token=${encodeURIComponent(accessToken)}`;

  const res = await fetch(url);
  const cuerpo = (await res.json().catch(() => null)) as {
    pricing_analytics?: { data?: { data_points?: PuntoMeta[] }[] };
    error?: { message?: string };
  } | null;

  if (!res.ok || !cuerpo || cuerpo.error) {
    return { error: cuerpo?.error?.message || `Meta respondió ${res.status}.` };
  }

  const puntos = (cuerpo.pricing_analytics?.data ?? []).flatMap((d) => d.data_points ?? []);

  const porCategoria = new Map<string, GastoPorCategoria>();
  const porMes = new Map<string, { mes: string; mensajes: number; costoUsd: number; cats: Map<string, GastoPorCategoria> }>();
  const porDia = new Map<string, { fecha: string; mensajes: number; costoUsd: number }>();
  let totalUsd = 0;
  let totalMensajes = 0;

  for (const p of puntos) {
    const costo = Number(p.cost) || 0;
    const mensajes = Number(p.volume) || 0;
    totalUsd += costo;
    totalMensajes += mensajes;

    const cat = p.pricing_category || "SIN_CATEGORIA";
    const acumCat = porCategoria.get(cat) ?? { categoria: cat, mensajes: 0, costoUsd: 0 };
    acumCat.mensajes += mensajes;
    acumCat.costoUsd += costo;
    porCategoria.set(cat, acumCat);

    if (p.start != null) {
      const fecha = fechaBolivia(p.start);
      const mes = fecha.slice(0, 7);
      const acumMes = porMes.get(mes) ?? { mes, mensajes: 0, costoUsd: 0, cats: new Map<string, GastoPorCategoria>() };
      acumMes.mensajes += mensajes;
      acumMes.costoUsd += costo;
      const catMes = acumMes.cats.get(cat) ?? { categoria: cat, mensajes: 0, costoUsd: 0 };
      catMes.mensajes += mensajes;
      catMes.costoUsd += costo;
      acumMes.cats.set(cat, catMes);
      porMes.set(mes, acumMes);

      const acumDia = porDia.get(fecha) ?? { fecha, mensajes: 0, costoUsd: 0 };
      acumDia.mensajes += mensajes;
      acumDia.costoUsd += costo;
      porDia.set(fecha, acumDia);
    }
  }

  const redondear = (n: number) => Number(n.toFixed(4));
  return {
    waba: wabaId,
    desde: fechaBolivia(desde),
    hasta: fechaBolivia(hasta),
    moneda: "USD",
    totalUsd: redondear(totalUsd),
    totalMensajes,
    porCategoria: [...porCategoria.values()]
      .map((c) => ({ ...c, costoUsd: redondear(c.costoUsd) }))
      .sort((a, b) => b.costoUsd - a.costoUsd),
    porMes: [...porMes.values()]
      .map((m) => ({
        mes: m.mes,
        mensajes: m.mensajes,
        costoUsd: redondear(m.costoUsd),
        porCategoria: [...m.cats.values()]
          .map((c) => ({ ...c, costoUsd: redondear(c.costoUsd) }))
          .sort((a, b) => b.costoUsd - a.costoUsd),
      }))
      .sort((a, b) => a.mes.localeCompare(b.mes)),
    porDia: [...porDia.values()]
      .map((d) => ({ ...d, costoUsd: redondear(d.costoUsd) }))
      .sort((a, b) => a.fecha.localeCompare(b.fecha)),
  };
}
