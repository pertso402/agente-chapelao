// Telas de entrada dos modos com login ou escolha de pessoa. A instalação atual
// abre direto (CENTRAL_AUTH_MODE=open) e não passa por aqui.
import { useState, type FormEvent } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readResponse } from "./shared";
import { Icon, Logo } from "./icons";

export function ChoosePerson({ members, loading, error, onEnter, onError }: {
  members: { user_id: string; display_name: string }[];
  loading: boolean;
  error: string;
  onEnter: () => void;
  onError: (message: string) => void;
}) {
  const [operator, setOperator] = useState("");
  const [busy, setBusy] = useState(false);
  async function enter(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    onError("");
    try {
      const r = await fetch("/api/internal/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: operator }),
      });
      const v = await readResponse(r);
      if (!r.ok) throw new Error(v.error || "Não foi possível entrar.");
      onEnter();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="access">
      <form className="access-card" onSubmit={enter}>
        <Logo size={56} />
        <h1>Quem está atendendo?</h1>
        <p>Este navegador vai lembrar a sua escolha.</p>
        <label className="field">
          Seu nome
          <select required value={operator} onChange={(e) => setOperator(e.target.value)}>
            <option value="">Selecione</option>
            {members.map((m) => (
              <option key={m.user_id} value={m.user_id}>{m.display_name}</option>
            ))}
          </select>
        </label>
        <button className="button primary" disabled={busy || loading || !operator}>
          {loading ? "Conferindo acesso…" : busy ? "Abrindo…" : "Abrir central"}
          <Icon name="arrow" size={18} />
        </button>
        {!loading && !members.length && !error && <p className="hint">A equipe ainda precisa ser cadastrada na configuração da central.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </form>
    </main>
  );
}

export function Login({ client, recovery, onRecovered, onToken }: {
  client: SupabaseClient | null;
  recovery: boolean;
  onRecovered: () => void;
  onToken: (token: string) => void;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [reset, setReset] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!client) return;
    setBusy(true);
    setError("");
    try {
      if (recovery) {
        const { error } = await client.auth.updateUser({ password });
        if (error) throw error;
        onRecovered();
      } else if (reset) {
        const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin });
        if (error) throw error;
        setNotice("Se o e-mail estiver cadastrado, você receberá as instruções.");
      } else {
        const { data, error } = await client.auth.signInWithPassword({ email, password });
        if (error) throw error;
        onToken(data.session?.access_token || "");
      }
    } catch {
      setError("Não deu certo. Confira os dados e tente de novo.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="access">
      <form className="access-card" onSubmit={submit}>
        <Logo size={56} />
        <h1>{recovery ? "Crie sua nova senha" : reset ? "Recuperar acesso" : "Central Chapelão"}</h1>
        {!recovery && (
          <label className="field">
            E-mail
            <input type="email" required autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
        )}
        {(!reset || recovery) && (
          <label className="field">
            Senha
            <input type="password" required minLength={8} autoComplete={recovery ? "new-password" : "current-password"} value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
        )}
        <button className="button primary" disabled={busy}>
          {busy ? "Aguarde…" : recovery ? "Salvar senha" : reset ? "Enviar instruções" : "Entrar"}
        </button>
        {!recovery && (
          <button className="link" type="button" onClick={() => { setReset(!reset); setError(""); }}>
            {reset ? "Voltar" : "Esqueci minha senha"}
          </button>
        )}
        {error && <p className="form-error" role="alert">{error}</p>}
        {notice && <p className="hint" role="status">{notice}</p>}
      </form>
    </main>
  );
}
