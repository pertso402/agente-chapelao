// Tipos e textos usados por toda a central.
export type Config = {
  supabaseUrl: string;
  publishableKey: string;
  restaurantId: string;
  demo: boolean;
  authMode: "password" | "internal_network" | "trusted_device" | "open";
};
export type Me = { id: string; name: string; role: string };
export type Instance = {
  id: string;
  label: string;
  ai_enabled: boolean;
  connection_state: string;
  checked_at: string;
};
export type Member = { user_id: string; display_name: string; role: string };
export type Conversation = {
  id: string;
  instance_id: string;
  customer_name: string;
  phone: string | null;
  chat_jid: string;
  state: string;
  assignee_id: string | null;
  label?: string;
  reason_detail?: string | null;
  reason_code?: string | null;
  summary?: string | null;
  waiting_since?: string | null;
  created_at: string;
  cycle: number;
  last_at?: string;
  last_text?: string | null;
  last_direction?: string | null;
  last_kind?: string | null;
};
export type Message = {
  id: string;
  direction: string;
  author: string;
  author_id: string | null;
  kind: string;
  text: string;
  status: string;
  created_at: string;
  provider_at: string | null;
  cycle: number;
};
export type Api = (url: string, init?: RequestInit) => Promise<any>;

export async function readResponse(response: Response) {
  try {
    return await response.json();
  } catch {
    throw new Error(
      "A central está temporariamente indisponível. Tente novamente.",
    );
  }
}

// Motivo do chamado em linguagem de balcão. Códigos que não estão aqui usam o
// texto que a própria IA escreveu (reason_detail).
const REASONS: Record<string, string> = {
  customer_request: "Pediu um atendente",
  order_change: "Quer mudar o pedido",
  payment_issue: "Problema no pagamento",
  complaint: "Reclamação",
  unsupported_media: "Mandou um arquivo",
  missing_knowledge: "A IA não soube responder",
  ai_error: "A IA teve um erro",
  clarification_limit: "A IA não entendeu o cliente",
  external_reply: "Equipe respondeu pelo celular",
  human_queue: "Esperando a equipe",
  instance_paused: "IA desligada neste número",
  legacy_uncertain: "Confira se o pedido foi gravado",
};
export function reason(c: Conversation) {
  if (!c.reason_code || c.reason_code === "manual_claim") return "";
  return REASONS[c.reason_code] || c.reason_detail || "Precisa da equipe";
}
export function reasonDetail(c: Conversation) {
  const title = reason(c);
  return [c.reason_detail, c.summary]
    .filter((t, i, all) => t && t !== title && all.indexOf(t) === i)
    .join(" ");
}

export function hour(date: string) {
  return new Date(date).toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}
function daysAgo(date: string) {
  return Math.round(
    (new Date(new Date().toDateString()).getTime() -
      new Date(new Date(date).toDateString()).getTime()) /
      86400000,
  );
}
// Horário no estilo do WhatsApp: hora se for hoje, "ontem" ou a data.
export function when(date: string) {
  const days = daysAgo(date);
  if (days <= 0) return hour(date);
  if (days === 1) return "ontem";
  return new Date(date).toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
  });
}
export function day(date: string) {
  const days = daysAgo(date);
  if (days <= 0) return "Hoje";
  if (days === 1) return "Ontem";
  return new Date(date).toLocaleDateString("pt-BR", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}
export function minutesSince(date: string) {
  return Math.max(
    0,
    Math.floor((Date.now() - new Date(date).getTime()) / 60000),
  );
}
export function elapsed(date: string) {
  const m = minutesSince(date);
  if (m < 1) return "agora";
  if (m < 60) return m + " min";
  if (m < 1440) return Math.floor(m / 60) + "h" + String(m % 60).padStart(2, "0");
  return Math.floor(m / 1440) + (m < 2880 ? " dia" : " dias");
}

export function phone(value: string | null) {
  if (!value) return "Sem telefone";
  const br = value.match(/^55(\d{2})(\d{4,5})(\d{4})$/);
  return br ? `(${br[1]}) ${br[2]}-${br[3]}` : "+" + value;
}
export function hasName(c: Conversation) {
  return /[\p{L}\d]/u.test(c.customer_name || "");
}
export function displayName(c: Conversation) {
  return hasName(c) ? c.customer_name : c.phone ? phone(c.phone) : "Cliente";
}
export function initials(name: string) {
  return (name.match(/[\p{L}\d]+/gu) || [])
    .slice(0, 2)
    .map((word) => Array.from(word)[0])
    .join("")
    .toUpperCase();
}
// Cor fixa por cliente: ajuda a reconhecer a conversa de relance.
export function tint(id: string) {
  let sum = 0;
  for (const char of id) sum = (sum * 31 + char.charCodeAt(0)) % 997;
  return "tint-" + (sum % 6);
}
export function numberName(label?: string) {
  const name = (label || "").replace(/^WhatsApp\s+/i, "");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const KINDS: Record<string, string> = {
  image: "📷 Foto",
  audio: "🎤 Áudio",
  document: "📎 Arquivo",
  video: "🎬 Vídeo",
  sticker: "Figurinha",
};
// A Evolution grava "[image]" quando a mídia vem sem legenda.
export function caption(kind: string | null | undefined, text?: string | null) {
  const clean = (text || "").trim();
  return kind && kind !== "text" && /^\[[^\]]*\]$/.test(clean) ? "" : clean;
}
export function preview(c: Conversation) {
  const kind = c.last_kind && KINDS[c.last_kind];
  const text = caption(c.last_kind, c.last_text);
  return [kind, text].filter(Boolean).join(" · ") || "Conversa iniciada";
}
