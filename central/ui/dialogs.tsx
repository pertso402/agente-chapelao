import { useEffect, useRef, useState, type ReactNode } from "react";
import { numberName, type Api, type Instance, type Me, type Member } from "./shared";
import { Icon } from "./icons";

export function Dialog({ title, className = "", onClose, children }: {
  title: string;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className={"dialog " + className}
      aria-label={title}
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
    >
      <div className="dialog-body">
        <header>
          <h2>{title}</h2>
          <button type="button" className="icon-button" aria-label="Fechar" onClick={() => ref.current?.close()}>
            <Icon name="close" />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

export type Question = {
  title: string;
  text: string;
  confirm: string;
  danger?: boolean;
  note?: string; // quando presente, pede uma observação (mínimo 8 letras)
  action: (note: string) => void;
};
export function Confirm({ question, onClose }: { question: Question; onClose: () => void }) {
  const [note, setNote] = useState(question.note || "");
  const asksNote = question.note !== undefined;
  return (
    <Dialog title={question.title} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          question.action(note.trim());
          onClose();
        }}
      >
        <p>{question.text}</p>
        {asksNote && (
          <label className="field">
            O que você viu no celular?
            <textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
        )}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>Cancelar</button>
          <button className={"button " + (question.danger ? "danger" : "primary")} disabled={asksNote && note.trim().length < 8}>
            {question.confirm}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const JOB_NAMES: Record<string, string> = { failed: "com falha", quarantine: "para conferir", pending: "na fila", running: "em andamento" };
const MESSAGE_NAMES: Record<string, string> = { unknown: "Envios incertos", failed: "Mensagens não enviadas" };

export function Settings({ api, instances, me, busy, openAccess, onToggleAI, onClose, onError }: {
  api: Api;
  instances: Instance[];
  me: Me | null;
  busy: boolean;
  openAccess: boolean;
  onToggleAI: (i: Instance) => void;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [access, setAccess] = useState<(Member & { active: boolean })[]>([]);
  const [saving, setSaving] = useState(false);
  const [operations, setOperations] = useState<{
    jobs: { type: string; status: string; count: number }[];
    messages: { status: string; count: number }[];
  } | null>(null);
  useEffect(() => {
    api("/operations").then(setOperations).catch((e) => onError(e.message));
    api("/team/access").then(setAccess).catch((e) => onError(e.message));
  }, [api]);
  return (
    <Dialog title="Ajustes" className="drawer" onClose={onClose}>
      <section>
        <h3>Números de WhatsApp</h3>
        {instances.map((i) => (
          <div className="setting" key={i.id}>
            <div>
              <strong>{numberName(i.label)}</strong>
              <small className={i.connection_state === "open" ? "ok" : "bad"}>
                {i.connection_state === "open" ? "Conectado" : "Desconectado"}
              </small>
            </div>
            <label className="switch">
              <span>{i.ai_enabled ? "IA ligada" : "IA desligada"}</span>
              <input
                type="checkbox"
                role="switch"
                aria-label={"IA no número " + numberName(i.label)}
                checked={i.ai_enabled}
                disabled={busy}
                onChange={() => onToggleAI(i)}
              />
            </label>
          </div>
        ))}
        <p className="hint">Ligar a IA não tira ninguém da espera. Quem já está esperando continua com a equipe.</p>
      </section>
      <section>
        <h3>Equipe</h3>
        {openAccess && <p className="hint">Hoje a central abre direto pelo link, para qualquer pessoa que tiver o endereço.</p>}
        {access.map((m) => (
          <div className="setting" key={m.user_id}>
            <div>
              <strong>{m.display_name}</strong>
              <small>{m.active ? "Com acesso" : "Sem acesso"}</small>
            </div>
            {m.user_id !== me?.id && (
              <button
                className="button small"
                disabled={saving}
                onClick={async () => {
                  setSaving(true);
                  try {
                    await api("/team/" + m.user_id + "/access", {
                      method: "POST",
                      headers: { "Idempotency-Key": crypto.randomUUID() },
                      body: JSON.stringify({ active: !m.active }),
                    });
                    setAccess(await api("/team/access"));
                  } catch (e) {
                    onError((e as Error).message);
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                {m.active ? "Tirar acesso" : "Dar acesso"}
              </button>
            )}
          </div>
        ))}
      </section>
      <details>
        <summary>Informações técnicas</summary>
        {operations && !operations.jobs.length && !operations.messages.length && <p className="hint">Nada pendente.</p>}
        <ul>
          {operations?.messages.map((m) => (
            <li key={m.status}>{MESSAGE_NAMES[m.status] || m.status}: <b>{m.count}</b></li>
          ))}
          {operations?.jobs.map((j) => (
            <li key={j.type + j.status}>Tarefa {j.type} {JOB_NAMES[j.status] || j.status}: <b>{j.count}</b></li>
          ))}
        </ul>
      </details>
    </Dialog>
  );
}
