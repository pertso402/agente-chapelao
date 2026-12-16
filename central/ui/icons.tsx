import type { ReactNode } from "react";
const paths: Record<string, ReactNode> = {
  search: (<><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>),
  bell: <path d="M18 8a6 6 0 0 0-12 0c0 7-3 8-3 9h18c0-1-3-2-3-9M10 21h4" />,
  mute: <path d="M8.7 3A6 6 0 0 1 18 8c0 3 .5 5 1.2 6.5M17 17H3c0-1 3-2 3-9 0-.6.1-1.2.3-1.7M10 21h4M3 3l18 18" />,
  send: <path d="M21 3 10 14M21 3l-7 18-4-7-7-4 18-7Z" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  clock: (<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>),
  down: <path d="m6 9 6 6 6-6" />,
  back: <path d="m15 5-7 7 7 7" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  arrow: <path d="m9 5 7 7-7 7" />,
  logout: <path d="M9 4H4v16h5M15 8l4 4-4 4M9 12h10" />,
  user: (<><circle cx="12" cy="8" r="4" /><path d="M4 21v-1a8 8 0 0 1 16 0v1" /></>),
  robot: (<><rect x="4" y="8" width="16" height="12" rx="4" /><path d="M12 4v4M9 13v1.5M15 13v1.5" /></>),
  pause: <path d="M9 5v14M15 5v14" />,
  alert: (<><path d="M12 3 2 20h20L12 3Z" /><path d="M12 10v4M12 17v.01" /></>),
  file: <path d="M14 3H6v18h12V7l-4-4ZM14 3v4h4" />,
  settings: (<><path d="M4 7h9M19 7h1M4 17h1M11 17h9" /><circle cx="16" cy="7" r="3" /><circle cx="8" cy="17" r="3" /></>),
};
export function Icon({ name, size = 20 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}
// O chapéu da casa, com a faixa nas cores do Chapelão.
export function Logo({ size = 40 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true">
      <rect width="48" height="48" rx="14" fill="#e6392f" />
      <path d="M16 28c0-9 2.5-16 8-16s8 7 8 16" fill="#fff" />
      <path d="M15.8 26.5h16.4l.3 4H15.5z" fill="#ffc72b" />
      <path d="M6 28c3 5.5 10 8 18 8s15-2.5 18-8c-4 2-10.5 3-18 3s-14-1-18-3Z" fill="#fff" />
    </svg>
  );
}
// Tiques iguais aos do WhatsApp, que a equipe já conhece.
export function Ticks({ status }: { status: string }) {
  const labels: Record<string, string> = {
    pending: "Enviando",
    sending: "Enviando",
    accepted: "Enviada",
    delivered: "Entregue",
    read: "Lida",
  };
  if (status === "failed") return <span className="tick-text bad">Não enviada</span>;
  if (status === "unknown") return <span className="tick-text warn">Envio incerto</span>;
  if (status === "cancelled") return <span className="tick-text">Cancelada</span>;
  if (!labels[status]) return null;
  return (
    <span className={"ticks " + status} role="img" aria-label={labels[status]} title={labels[status]}>
      {status === "pending" || status === "sending" ? (
        <Icon name="clock" size={13} />
      ) : (
        <svg width="18" height="13" viewBox="0 0 18 13" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m1.5 7 3.5 3.5L12 3" />
          {status !== "accepted" && <path d="m8.5 10 .5.5L16 3" />}
        </svg>
      )}
    </span>
  );
}
