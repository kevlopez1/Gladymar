/**
 * Almacén de conversaciones por usuario (multi-turno).
 *
 * La Messages API de Claude no tiene estado: hay que reenviar todo el historial
 * en cada llamada. Aquí guardamos ese historial por número de teléfono.
 *
 * Implementación en memoria (suficiente para empezar / un solo proceso).
 * Para producción multi-instancia, reemplaza por Redis/DB respetando la interfaz
 * `SessionStore`.
 */
import type Anthropic from "@anthropic-ai/sdk";

export type ChatMessage = Anthropic.MessageParam;

export interface SessionStore {
  get(userId: string): ChatMessage[];
  set(userId: string, messages: ChatMessage[]): void;
  reset(userId: string): void;
}

interface SessionEntry {
  messages: ChatMessage[];
  updatedAt: number;
}

export class InMemorySessionStore implements SessionStore {
  private sessions = new Map<string, SessionEntry>();
  private readonly ttlMs: number;
  /** Máximo de mensajes (user+assistant) que conservamos por usuario. */
  private readonly maxMessages: number;

  constructor(ttlMinutes = 120, maxMessages = 40) {
    this.ttlMs = ttlMinutes * 60 * 1000;
    this.maxMessages = maxMessages;
  }

  get(userId: string): ChatMessage[] {
    const entry = this.sessions.get(userId);
    if (!entry) return [];
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      // Sesión expirada: empezar de cero.
      this.sessions.delete(userId);
      return [];
    }
    return historialValido(entry.messages);
  }

  set(userId: string, messages: ChatMessage[]): void {
    // Recortamos historial viejo para no crecer sin límite ni inflar tokens.
    const trimmed = historialValido(this.trim(messages));
    this.sessions.set(userId, { messages: trimmed, updatedAt: Date.now() });
  }

  reset(userId: string): void {
    this.sessions.delete(userId);
  }

  /**
   * Conserva los últimos `maxMessages`, asegurando que el historial empiece
   * en un mensaje de rol "user" (requisito de la API).
   */
  private trim(messages: ChatMessage[]): ChatMessage[] {
    let result = messages;
    if (result.length > this.maxMessages) {
      result = result.slice(result.length - this.maxMessages);
    }
    const firstUser = result.findIndex((m) => m.role === "user");
    return firstUser > 0 ? result.slice(firstUser) : result;
  }
}

type Bloque = { type: string; id?: string; tool_use_id?: string };
const bloques = (m: ChatMessage | undefined): Bloque[] =>
  m && Array.isArray(m.content) ? (m.content as Bloque[]) : [];

/**
 * Deja el historial en una forma que la API acepta.
 *
 * Cada `tool_use` del asistente tiene que tener su `tool_result` en el mensaje
 * siguiente, y cada `tool_result` su `tool_use` en el anterior. Si no, la API
 * rechaza con 400 TODOS los mensajes que siguen de esa persona y la conversación
 * queda trabada hasta que vence la sesión (08/12/2026: tres 400 seguidos con el
 * mismo `toolu_…` a la misma clienta). Pasa cuando un turno se corta por
 * `max_tokens` con un `tool_use` a medio pedir, o cuando el recorte deja un
 * `tool_result` como primer mensaje. Se sacan los bloques huérfanos y se
 * conserva el texto.
 */
export function historialValido(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "assistant") {
      const ids = bloques(m).filter((b) => b.type === "tool_use").map((b) => b.id);
      if (ids.length) {
        const siguientes = new Set(
          bloques(messages[i + 1]).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id),
        );
        const completo = messages[i + 1]?.role === "user" && ids.every((id) => siguientes.has(id));
        if (!completo) {
          const resto = bloques(m).filter((b) => b.type !== "tool_use");
          if (resto.length) out.push({ ...m, content: resto as ChatMessage["content"] });
          continue;
        }
      }
    } else if (Array.isArray(m.content)) {
      const previos = new Set(
        (out[out.length - 1]?.role === "assistant" ? bloques(out[out.length - 1]) : [])
          .filter((b) => b.type === "tool_use")
          .map((b) => b.id),
      );
      const resto = bloques(m).filter((b) => b.type !== "tool_result" || previos.has(b.tool_use_id));
      if (!resto.length) continue;
      if (resto.length !== bloques(m).length) {
        out.push({ ...m, content: resto as ChatMessage["content"] });
        continue;
      }
    }
    out.push(m);
  }
  // La API exige que el historial empiece con "user".
  const primero = out.findIndex((m) => m.role === "user");
  return primero > 0 ? out.slice(primero) : primero < 0 ? [] : out;
}
