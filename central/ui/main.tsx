import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import "@fontsource-variable/figtree/wght.css";
import "./style.css";
import { ChoosePerson, Login } from "./access";
import { Confirm, Settings, type Question } from "./dialogs";
import { Icon, Logo, Ticks } from "./icons";
import { Media, RichText } from "./messages";
import {
  caption, day, displayName, elapsed, hasName, hour, initials, minutesSince,
  numberName, phone, preview, readResponse, reason, reasonDetail, tint, when,
  type Config, type Conversation, type Instance, type Me, type Member, type Message,
} from "./shared";

// Uma lista só, na ordem do que precisa de atenção.
const SECTIONS = [
  { id: "waiting_human", title: "Esperando você" },
  { id: "human", title: "Em atendimento" },
  { id: "ai", title: "A IA está cuidando" },
  { id: "closed", title: "Encerradas" },
] as const;
type Section = { items: Conversation[]; hasMore: boolean };
const LATE_MINUTES = 10; // espera a partir da qual o aviso fica vermelho
const POLL_MS = 1500;

function remembered(key: string, fallback: string) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function remember(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* navegação privada */ }
}

// A credencial de ativação fica no fragmento, nunca na query ou no referrer.
let activationToken = new URLSearchParams(window.location.hash.slice(1)).get("activate");
if (activationToken) window.history.replaceState(null, "", window.location.pathname + window.location.search);

function Avatar({ c }: { c: Conversation }) {
  return (
    <span className={"avatar " + tint(c.id)} aria-hidden="true">
      {hasName(c) ? initials(c.customer_name) : <Icon name="user" />}
    </span>
  );
}

function App() {
  const [config, setConfig] = useState<Config | null>(null);
  const [client, setClient] = useState<SupabaseClient | null>(null);
  const [token, setToken] = useState("");
  const [me, setMe] = useState<Me | null>(null);
  const [instances, setInstances] = useState<Instance[]>([]);
  const [team, setTeam] = useState<Member[]>([]);
  const [sections, setSections] = useState<Record<string, Section>>({});
  const [closedUp, setClosedUp] = useState<string[]>(() => remembered("central.fechadas", "closed").split(",").filter(Boolean));
  const [selected, setSelected] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [older, setOlder] = useState(false);
  const [instance, setInstance] = useState("");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [sound, setSound] = useState(false);
  const [settings, setSettings] = useState(false);
  const [question, setQuestion] = useState<Question | null>(null);
  const [internalMembers, setInternalMembers] = useState<{ user_id: string; display_name: string }[]>([]);
  const [internalLoading, setInternalLoading] = useState(false);
  const [recovery, setRecovery] = useState(false);

  const audio = useRef<AudioContext | null>(null);
  const leader = useRef(false);
  const countRef = useRef(0);
  const keys = useRef(new Map<string, string>());
  const generation = useRef(0);
  const metaAt = useRef(0);
  const pages = useRef<Record<string, number>>({});
  const selectedId = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const atBottom = useRef(true);
  const anchor = useRef<number | null>(null);
  const composer = useRef<HTMLTextAreaElement | null>(null);

  const open = config?.authMode === "open";

  // ─── Acesso ────────────────────────────────────────────────────────────────
  const clearSession = useCallback(() => {
    selectedId.current = null;
    metaAt.current = 0;
    setToken("");
    setMe(null);
    setSections({});
    setMessages([]);
    setSelected(null);
    setDrafts({});
    setSound(false);
  }, []);
  const logout = useCallback(async () => {
    if (config && config.authMode !== "password") {
      const response = await fetch("/api/internal/logout", { method: "POST" });
      if (!response.ok) {
        setError("Não foi possível trocar a pessoa. Tente novamente.");
        return;
      }
    }
    clearSession();
    if (client) await client.auth.signOut();
  }, [client, config, clearSession]);
  useEffect(() => {
    fetch("/api/config")
      .then((r) => readResponse(r))
      .then((c: Config) => {
        setConfig(c);
        if (c.authMode === "open") return setToken("shared-access");
        if (c.authMode !== "password") return;
        if (c.demo) return setToken("demo");
        const sb = createClient(c.supabaseUrl, c.publishableKey);
        setClient(sb);
        sb.auth.getSession().then(({ data }) => setToken(data.session?.access_token || ""));
        sb.auth.onAuthStateChange((event, session) => {
          setToken(session?.access_token || "");
          if (event === "PASSWORD_RECOVERY") setRecovery(true);
        });
      })
      .catch(() => setError("Não foi possível abrir a central. Recarregue a página."));
  }, []);
  useEffect(() => {
    if (!config || config.authMode === "password" || config.authMode === "open" || token) return;
    let active = true;
    setInternalLoading(true);
    const activate = activationToken;
    activationToken = null;
    (async () => {
      try {
        if (activate) {
          const r = await fetch("/api/internal/enroll", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token: activate }),
          });
          const v = await readResponse(r);
          if (!r.ok) throw new Error(v.error || "Não foi possível ativar este aparelho.");
        }
        const r = await fetch("/api/internal/access");
        const v = await readResponse(r);
        if (!r.ok) throw new Error(v.error || "Acesso interno indisponível.");
        if (!active) return;
        setInternalMembers(v.members);
        if (v.selected) setToken("internal-session");
      } catch (e) {
        if (active) setError((e as Error).message);
      } finally {
        if (active) setInternalLoading(false);
      }
    })();
    return () => { active = false; };
  }, [config, token]);

  const api = useCallback(
    async (url: string, init: RequestInit = {}) => {
      const response = await fetch("/api" + url, {
        ...init,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token, ...init.headers },
      });
      // No acesso aberto não há sessão para refazer: só mostra o erro.
      if (!open && (response.status === 401 || (response.status === 403 && !init.method))) clearSession();
      const value = await readResponse(response);
      if (!response.ok) throw new Error(value.error || "Não deu certo. Tente de novo.");
      return value;
    },
    [token, open, clearSession],
  );

  // ─── Aviso sonoro ──────────────────────────────────────────────────────────
  const tone = useCallback(async () => {
    const a = audio.current;
    if (!a) return;
    await a.resume();
    [660, 880].forEach((frequency, i) => {
      const o = a.createOscillator(), g = a.createGain(), start = a.currentTime + i * 0.16;
      o.connect(g);
      g.connect(a.destination);
      o.frequency.value = frequency;
      g.gain.setValueAtTime(0.14, start);
      g.gain.exponentialRampToValueAtTime(0.001, start + 0.4);
      o.start(start);
      o.stop(start + 0.45);
    });
  }, []);
  const turnSoundOn = useCallback(async () => {
    try {
      audio.current ??= new AudioContext();
      await tone();
      setSound(true);
      remember("central.som", "1");
    } catch {
      setSound(false);
      setError("O navegador bloqueou o som. Clique no sino para tentar de novo.");
    }
  }, [tone]);
  // Os navegadores só liberam som depois de um clique. Quem já tinha ligado
  // não precisa procurar o botão: o primeiro clique na tela religa.
  useEffect(() => {
    if (!token || remembered("central.som", "") !== "1") return;
    const wake = (e: Event) => {
      if (!(e.target as Element).closest?.("[data-som]")) turnSoundOn();
    };
    window.addEventListener("click", wake, { once: true });
    return () => window.removeEventListener("click", wake);
  }, [token, turnSoundOn]);
  // Com várias abas abertas, só uma toca.
  useEffect(() => {
    let release: (() => void) | undefined, alive = true, trying = false;
    const take = () => {
      if (trying || !navigator.locks) return;
      trying = true;
      navigator.locks
        .request("chapelao-alert-sound", { ifAvailable: true }, async (lock) => {
          if (!lock || !alive) return;
          leader.current = true;
          await new Promise<void>((r) => { release = r; });
          leader.current = false;
        })
        .finally(() => { trying = false; });
    };
    take();
    const t = setInterval(take, 3000);
    return () => {
      alive = false;
      clearInterval(t);
      release?.();
      leader.current = false;
    };
  }, []);
  useEffect(() => {
    countRef.current = pending;
    document.title = (pending ? `(${pending}) ` : "") + "Central Chapelão";
    if (sound && pending > 0 && leader.current) tone().catch(() => setSound(false));
  }, [pending, sound, tone]);
  useEffect(() => {
    if (!sound) return;
    const t = setInterval(() => {
      if (countRef.current > 0 && leader.current) tone().catch(() => setSound(false));
    }, 30000);
    return () => clearInterval(t);
  }, [sound, tone]);

  // ─── Dados ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  // Busca as páginas que a pessoa já abriu, para a lista não encolher sozinha
  // a cada atualização.
  const loadSection = useCallback(
    async (state: string): Promise<Section> => {
      const base = "/conversations?" + new URLSearchParams({
        state,
        ...(state === "human" && !open ? { mine: "true" } : {}),
        ...(instance ? { instance } : {}),
        ...(query ? { search: query } : {}),
      });
      let items: Conversation[] = [], hasMore = true;
      for (let n = 0; hasMore && n < (pages.current[state] || 1); n++) {
        const r = await api(base + (items.length ? "&after=" + items.at(-1)!.id : ""));
        items = [...items, ...r.items.filter((x: Conversation) => !items.some((c) => c.id === x.id))];
        hasMore = r.hasMore;
      }
      return { items, hasMore };
    },
    [api, instance, query, open],
  );
  const loadMessages = useCallback(
    async (id: string, before?: string) => {
      const r = await api("/conversations/" + id + "/messages" + (before ? "?before=" + before : ""));
      if (selectedId.current !== id) return;
      const fresh: Message[] = r.items;
      if (before) {
        const el = scroller.current;
        anchor.current = el ? el.scrollHeight - el.scrollTop : null;
        atBottom.current = false;
        setMessages((old) => [...fresh.filter((m) => !old.some((o) => o.id === m.id)), ...old]);
        setOlder(r.hasMore);
        return;
      }
      // Mantém o histórico antigo que já foi aberto acima da página atual.
      setMessages((old) => {
        const start = fresh.length ? old.findIndex((m) => m.id === fresh[0].id) : -1;
        if (start <= 0) setOlder(r.hasMore);
        return start > 0 ? [...old.slice(0, start), ...fresh] : fresh;
      });
    },
    [api],
  );
  const visible = useCallback((id: string) => !!query || id === "waiting_human" || !closedUp.includes(id), [query, closedUp]);
  const refresh = useCallback(async () => {
    if (!token || !config) return;
    const gen = ++generation.current;
    const current = () => gen === generation.current;
    try {
      if (Date.now() - metaAt.current > 10000) {
        const [who, numbers, members] = await Promise.all([api("/me"), api("/instances"), api("/team")]);
        if (!current()) return;
        metaAt.current = Date.now();
        setMe(who);
        setInstances(numbers);
        setTeam(members);
      }
      const wanted = SECTIONS.map((s) => s.id).filter(visible);
      const id = selectedId.current;
      const [queue, detail, ...loaded] = await Promise.all([
        api("/queue-count"),
        id ? api("/conversations/" + id) : null,
        ...wanted.map(loadSection),
      ]);
      if (!current()) return;
      setPending(queue.count);
      setSections(Object.fromEntries(wanted.map((s, i) => [s, loaded[i]])));
      setOffline(false);
      if (id && selectedId.current === id) {
        const row = loaded.flatMap((s) => s.items).find((c) => c.id === id);
        setSelected((old) => old && { ...old, ...row, ...detail });
        await loadMessages(id);
      }
    } catch {
      if (current()) setOffline(true);
    }
  }, [token, config, api, visible, loadSection, loadMessages]);
  useEffect(() => {
    if (!token || !config) return;
    let alive = true, t: ReturnType<typeof setTimeout>;
    // Só agenda a próxima quando a atual termina: em conexão lenta os pedidos
    // não se atropelam.
    const loop = async () => {
      await refresh();
      if (alive) t = setTimeout(loop, config.authMode === "password" ? 30000 : POLL_MS);
    };
    loop();
    const focus = () => { if (!document.hidden) refresh(); };
    document.addEventListener("visibilitychange", focus);
    window.addEventListener("focus", focus);
    return () => {
      alive = false;
      clearTimeout(t);
      document.removeEventListener("visibilitychange", focus);
      window.removeEventListener("focus", focus);
    };
  }, [token, config, refresh]);
  // Com login por senha, o Supabase avisa as mudanças em tempo real.
  useEffect(() => {
    if (!token || !config || config.demo || config.authMode !== "password" || !client) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 100);
    };
    const channel = client.channel("central:" + config.restaurantId);
    for (const table of ["cw_instances", "cw_conversations", "cw_messages", "cw_handoffs"])
      channel.on("postgres_changes", { event: "*", schema: "public", table, filter: "restaurant_id=eq." + config.restaurantId }, changed);
    channel.subscribe((status) => { if (status === "SUBSCRIBED") refresh(); });
    return () => {
      clearTimeout(timer);
      client.removeChannel(channel);
    };
  }, [client, config, token, refresh]);

  // ─── Rolagem da conversa ───────────────────────────────────────────────────
  // Acompanha as mensagens novas só se a pessoa já estava no fim.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (anchor.current !== null) {
      el.scrollTop = el.scrollHeight - anchor.current;
      anchor.current = null;
    } else if (atBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages]);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const follow = new ResizeObserver(() => { if (atBottom.current) el.scrollTop = el.scrollHeight; });
    follow.observe(el);
    if (el.firstElementChild) follow.observe(el.firstElementChild);
    return () => follow.disconnect();
  }, [selected?.id]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(""), 3500);
    return () => clearTimeout(t);
  }, [notice]);

  // ─── Ações ─────────────────────────────────────────────────────────────────
  const leave = useCallback(() => {
    selectedId.current = null;
    setSelected(null);
    setMessages([]);
  }, []);
  // No celular, o botão "voltar" do aparelho fecha a conversa, não a central.
  useEffect(() => {
    window.addEventListener("popstate", leave);
    return () => window.removeEventListener("popstate", leave);
  }, [leave]);
  function goBack() {
    if (window.history.state?.conversa) window.history.back();
    else leave();
  }
  async function choose(c: Conversation) {
    if (selectedId.current === c.id) return;
    if (!window.history.state?.conversa) window.history.pushState({ conversa: true }, "");
    selectedId.current = c.id;
    atBottom.current = true;
    anchor.current = null;
    setSelected(c);
    setMessages([]);
    setOlder(false);
    setError("");
    try {
      await loadMessages(c.id);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function command(c: Conversation, action: string, body: unknown = {}, done = "") {
    const signature = JSON.stringify({ id: c.id, action, body });
    if (!keys.current.has(signature)) keys.current.set(signature, crypto.randomUUID());
    setBusy(action);
    setError("");
    try {
      await api("/conversations/" + c.id + "/" + action, {
        method: "POST",
        headers: { "Idempotency-Key": keys.current.get(signature)! },
        body: JSON.stringify(body),
      });
      keys.current.delete(signature);
      if (done) setNotice(done);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      await refresh();
      setBusy("");
    }
  }
  // Escrever já assume a conversa: um passo em vez de dois.
  async function reply(c: Conversation, own: boolean) {
    const text = (drafts[c.id] || "").trim();
    if (!text || busy) return;
    if (!own && !(await command(c, "claim"))) return;
    atBottom.current = true;
    // Só limpa o que foi enviado: a pessoa pode já estar escrevendo a próxima.
    if (await command(c, "messages", { text }))
      setDrafts((old) => ((old[c.id] || "").trim() === text ? { ...old, [c.id]: "" } : old));
  }
  async function toggleAI(i: Instance) {
    setBusy("ai");
    setError("");
    try {
      await api("/instances/" + i.id + "/ai", {
        method: "POST",
        headers: { "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ enabled: !i.ai_enabled }),
      });
      metaAt.current = 0;
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  function toggleSection(id: string) {
    const next = closedUp.includes(id) ? closedUp.filter((x) => x !== id) : [...closedUp, id];
    remember("central.fechadas", next.join(","));
    setClosedUp(next);
  }

  // ─── Telas ─────────────────────────────────────────────────────────────────
  if (!config || (!token && open))
    return (
      <div className="loading">
        <Logo size={56} />
        {error ? <p role="alert">{error}</p> : <p>Abrindo a central…</p>}
      </div>
    );
  if (!token && config.authMode !== "password")
    return <ChoosePerson members={internalMembers} loading={internalLoading} error={error} onError={setError} onEnter={() => setToken("internal-session")} />;
  if (!token || recovery)
    return <Login client={client} recovery={recovery} onToken={setToken} onRecovered={() => { setRecovery(false); setNotice("Senha atualizada."); }} />;

  const admin = me?.role === "admin";
  const disconnected = instances.filter((i) => i.connection_state !== "open");
  const waiting = sections.waiting_human?.items || [];
  const nextUp = [...waiting].sort((a, b) => (a.waiting_since || a.created_at).localeCompare(b.waiting_since || b.created_at))[0];
  const found = SECTIONS.reduce((n, s) => n + (sections[s.id]?.items.length || 0), 0);
  const ready = !!sections.waiting_human;

  const activeInstance = instances.find((i) => i.id === selected?.instance_id);
  const own = selected?.state === "human" && selected.assignee_id === me?.id;
  const canWrite = !!selected && (own || ["ai", "waiting_human"].includes(selected.state));
  const responsible = team.find((m) => m.user_id === selected?.assignee_id)?.display_name || "Outra pessoa";
  const draft = selected ? drafts[selected.id] || "" : "";
  const why = selected && ["waiting_human", "human"].includes(selected.state) ? reason(selected) : "";

  function row(c: Conversation) {
    const since = c.state === "waiting_human" ? c.waiting_since : null;
    const needsReply = c.state === "human" && c.last_direction === "in";
    const showNumber = instances.length > 1 && !/principal/i.test(c.label || "");
    return (
      <button key={c.id} className={"row" + (selected?.id === c.id ? " selected" : "")} onClick={() => choose(c)}>
        <Avatar c={c} />
        <span className="row-main">
          <span className="row-line">
            <strong>{displayName(c)}</strong>
            <time>{when(c.last_at || c.created_at)}</time>
          </span>
          <span className="row-line">
            <span className={"row-preview" + (needsReply ? " strong" : "")}>
              {c.last_direction === "out" && <Icon name="check" size={13} />}
              {preview(c)}
            </span>
            {needsReply && <span className="badge">Responder</span>}
          </span>
          {(since || showNumber) && (
            <span className="row-tags">
              {since && (
                <span className={"wait" + (minutesSince(since) >= LATE_MINUTES ? " late" : "")}>
                  <Icon name="clock" size={13} />
                  {elapsed(since)}
                </span>
              )}
              {since && reason(c) && <span className="row-reason">{reason(c)}</span>}
              {showNumber && <span className="number">{numberName(c.label)}</span>}
            </span>
          )}
        </span>
      </button>
    );
  }

  return (
    <div className={"shell" + (selected ? " chatting" : "")}>
      <aside className="inbox">
        <header className="inbox-head">
          <Logo />
          <h1>Chapelão</h1>
          <button
            data-som
            className={"sound" + (sound ? " on" : "")}
            aria-pressed={sound}
            onClick={() => {
              if (!sound) return turnSoundOn();
              setSound(false);
              remember("central.som", "0");
            }}
          >
            <Icon name={sound ? "bell" : "mute"} size={18} />
            {sound ? "Som ligado" : "Ligar som"}
          </button>
          {admin && (
            <button className="icon-button" onClick={() => setSettings(true)} title="Ajustes" aria-label="Ajustes">
              <Icon name="settings" />
            </button>
          )}
          {!open && (
            <button className="icon-button" onClick={logout} title={config.authMode === "password" ? "Sair" : "Trocar pessoa"} aria-label={config.authMode === "password" ? "Sair" : "Trocar pessoa"}>
              <Icon name="logout" />
            </button>
          )}
        </header>
        <div className="find">
          <label className="search">
            <Icon name="search" size={18} />
            <input type="search" aria-label="Buscar por nome ou telefone" placeholder="Buscar por nome ou telefone" value={search} onChange={(e) => { pages.current = {}; setSearch(e.target.value); }} />
          </label>
          {instances.length > 1 && (
            <select aria-label="Número de WhatsApp" value={instance} onChange={(e) => { pages.current = {}; setInstance(e.target.value); }}>
              <option value="">Todos os números</option>
              {instances.map((i) => (
                <option value={i.id} key={i.id}>{numberName(i.label)}</option>
              ))}
            </select>
          )}
        </div>
        {offline && <p className="strip warn" role="status">Sem conexão. Tentando de novo…</p>}
        {!offline && disconnected.length > 0 && (
          <p className="strip bad" role="alert">
            <Icon name="alert" size={18} />
            <span><b>{disconnected.map((i) => numberName(i.label)).join(" e ")}</b> sem conexão com o WhatsApp</span>
          </p>
        )}
        <div className="list">
          {query && ready && !found && (
            <div className="nothing">
              <strong>Ninguém encontrado</strong>
              <p>Tente outro nome ou só o final do telefone.</p>
            </div>
          )}
          {ready && SECTIONS.map(({ id, title }) => {
            const section = sections[id];
            const waitingAll = id === "waiting_human" && !instance && !query;
            const count = waitingAll ? pending : section?.items.length || 0;
            const shown = visible(id);
            if (query && !count) return null;
            const heading = (
              <>
                <i />
                {title}
                {section && <b>{count}{section.hasMore && !waitingAll ? "+" : ""}</b>}
              </>
            );
            return (
              <section key={id} className={"group " + id} aria-label={title}>
                <h2>
                  {id === "waiting_human" || query ? (
                    <span className="group-title">{heading}</span>
                  ) : (
                    <button className="group-title" aria-expanded={shown} onClick={() => toggleSection(id)}>
                      {heading}
                      <Icon name="down" size={16} />
                    </button>
                  )}
                </h2>
                {shown && section?.items.map(row)}
                {shown && section && !section.items.length && (
                  <p className="group-empty">
                    {id === "waiting_human" ? "Ninguém esperando. Tudo em dia!" : "Nenhuma conversa aqui."}
                  </p>
                )}
                {shown && section?.hasMore && (
                  <button className="more" onClick={() => { pages.current[id] = (pages.current[id] || 1) + 1; refresh(); }}>
                    Ver mais
                  </button>
                )}
              </section>
            );
          })}
        </div>
        {config.demo && <p className="demo">Demonstração com clientes fictícios. Nada é enviado.</p>}
      </aside>

      {selected ? (
        <main className="chat" key={selected.id}>
          <header className="chat-head">
            <button className="icon-button back" onClick={goBack} aria-label="Voltar para a lista">
              <Icon name="back" size={24} />
            </button>
            <Avatar c={selected} />
            <div className="chat-who">
              <h2>{displayName(selected)}</h2>
              <p>
                {phone(selected.phone)}
                {instances.length > 1 && activeInstance && <> · {numberName(activeInstance.label)}</>}
              </p>
            </div>
            {selected.state !== "closed" && (
              <div className="chat-actions">
                {["ai", "waiting_human"].includes(selected.state) && (
                  <button
                    className="button primary"
                    disabled={!!busy}
                    onClick={async () => {
                      if (await command(selected, "claim", {}, "Conversa com você. A IA não responde mais.")) composer.current?.focus();
                    }}
                  >
                    <Icon name="user" size={18} />
                    Assumir
                  </button>
                )}
                {own && activeInstance?.ai_enabled && (
                  <button className="button ai" disabled={!!busy} title="A IA volta a responder na próxima mensagem do cliente" onClick={() => command(selected, "resume-ai", {}, "A IA responde a partir da próxima mensagem.")}>
                    <Icon name="robot" size={18} />
                    Devolver à IA
                  </button>
                )}
                {own && (
                  <button className="button" disabled={!!busy} title="Volta para a lista Esperando você" onClick={() => command(selected, "release", {}, "Conversa de volta na espera.")}>
                    <Icon name="pause" size={18} />
                    Pôr na espera
                  </button>
                )}
                {selected.state === "human" && admin && !open && team.length > 1 && (
                  <select aria-label="Transferir para" value="" disabled={!!busy} onChange={(e) => e.target.value && command(selected, "transfer", { userId: e.target.value }, "Conversa transferida.")}>
                    <option value="">Transferir…</option>
                    {team.filter((t) => t.user_id !== selected.assignee_id).map((t) => (
                      <option key={t.user_id} value={t.user_id}>{t.display_name}</option>
                    ))}
                  </select>
                )}
                {(own || admin) && (
                  <button
                    className="button"
                    disabled={!!busy}
                    onClick={() =>
                      setQuestion({
                        title: "Encerrar a conversa?",
                        text: displayName(selected) + " sai da lista. A conversa só volta quando o cliente escrever de novo.",
                        confirm: "Encerrar",
                        action: () => command(selected, "close", {}, "Conversa encerrada."),
                      })
                    }
                  >
                    <Icon name="check" size={18} />
                    Encerrar
                  </button>
                )}
              </div>
            )}
          </header>
          {why && (
            <div className="why">
              <Icon name="alert" size={20} />
              <p>
                <strong>{why}</strong>
                {reasonDetail(selected) && <span>{reasonDetail(selected)}</span>}
              </p>
              {selected.state === "waiting_human" && selected.waiting_since && (
                <time>{minutesSince(selected.waiting_since) ? "há " : ""}{elapsed(selected.waiting_since)}</time>
              )}
            </div>
          )}
          <div
            className="messages"
            ref={scroller}
            tabIndex={0}
            role="log"
            aria-label="Mensagens"
            onScroll={(e) => {
              const el = e.currentTarget;
              atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}
          >
            <div className="thread">
              {older && (
                <button className="more" onClick={() => loadMessages(selected.id, messages[0]?.id).catch((e) => setError(e.message))}>
                  Ver mensagens anteriores
                </button>
              )}
              {messages.map((m, i) => {
                const at = m.provider_at || m.created_at;
                const before = messages[i - 1];
                const newDay = !before || day(before.provider_at || before.created_at) !== day(at);
                const author =
                  m.author === "ai" ? "IA"
                  : m.author === "external" ? "Equipe, pelo celular"
                  : m.author === "system" ? "Sistema"
                  : open ? "Equipe"
                  : team.find((t) => t.user_id === m.author_id)?.display_name || "Equipe";
                const sameAuthor = !newDay && before?.author === m.author && before?.author_id === m.author_id;
                const text = caption(m.kind, m.text);
                return (
                  <Fragment key={m.id}>
                    {newDay && <div className="day">{day(at)}</div>}
                    <article className={"bubble " + (m.direction === "out" ? "out " + m.author : "in") + (sameAuthor ? " follow" : "")}>
                      {m.direction === "out" && !sameAuthor && (
                        <div className="by">
                          {m.author === "ai" && <Icon name="robot" size={14} />}
                          {author}
                        </div>
                      )}
                      {m.kind !== "text" && <Media message={m} token={token} />}
                      {text && <RichText text={text} />}
                      <footer>
                        <time>{hour(at)}</time>
                        {m.direction === "out" && <Ticks status={m.status} />}
                      </footer>
                      {m.status === "unknown" && admin && (
                        <button
                          className="link"
                          onClick={() =>
                            setQuestion({
                              title: "Conferir envio",
                              text: "Não deu para saber se esta mensagem chegou. Olhe a conversa no celular da loja antes de mandar de novo. Depois de registrar, ela fica marcada como não enviada e a conversa é liberada.",
                              confirm: "Registrar",
                              note: "",
                              action: (note) => command(selected, "resolve-message", { messageId: m.id, note }, "Conferência registrada."),
                            })
                          }
                        >
                          Já conferi no celular
                        </button>
                      )}
                    </article>
                  </Fragment>
                );
              })}
            </div>
          </div>
          <footer className="composer">
            {canWrite ? (
              <form onSubmit={(e) => { e.preventDefault(); reply(selected, own); }}>
                {!own && (
                  <p className="composer-hint">
                    {selected.state === "ai"
                      ? "A IA está respondendo este cliente. Se você enviar, a conversa passa para você."
                      : "Ao enviar, a conversa passa para você."}
                  </p>
                )}
                <textarea
                  ref={composer}
                  aria-label="Sua resposta"
                  placeholder="Escreva sua resposta"
                  rows={1}
                  maxLength={4000}
                  value={draft}
                  onChange={(e) => {
                    const text = e.target.value;
                    setDrafts((old) => ({ ...old, [selected.id]: text }));
                  }}
                  onKeyDown={(e) => {
                    // No celular o Enter quebra linha, como no WhatsApp.
                    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing || matchMedia("(pointer: coarse)").matches) return;
                    e.preventDefault();
                    reply(selected, own);
                  }}
                />
                <button className="send" disabled={!!busy || !draft.trim()} aria-label={own ? "Enviar" : "Assumir e enviar"} title={own ? "Enviar" : "Assumir e enviar"}>
                  <Icon name="send" size={22} />
                </button>
              </form>
            ) : selected.state === "closed" ? (
              <p className="locked">Conversa encerrada. Ela volta para a lista quando o cliente escrever.</p>
            ) : (
              <div className="locked">
                <p>{responsible} está atendendo este cliente.</p>
                {admin && me && (
                  <button className="button" disabled={!!busy} onClick={() => command(selected, "transfer", { userId: me.id }, "Conversa com você.")}>
                    Atender no lugar
                  </button>
                )}
              </div>
            )}
          </footer>
        </main>
      ) : (
        <main className="blank">
          {pending > 0 && nextUp ? (
            <>
              <strong className="blank-count">{pending}</strong>
              <h2>{pending === 1 ? "pessoa esperando você" : "pessoas esperando você"}</h2>
              <p>{displayName(nextUp)} é quem espera há mais tempo.</p>
              <button className="button primary big" onClick={() => choose(nextUp)}>
                Abrir conversa
                <Icon name="arrow" size={18} />
              </button>
            </>
          ) : ready ? (
            <>
              <Logo size={72} />
              <h2>{pending ? "Escolha uma conversa" : "Ninguém esperando"}</h2>
              <p>Clique em um cliente ao lado para acompanhar.</p>
            </>
          ) : null}
        </main>
      )}

      <div className="toasts">
        {error && (
          <div className="toast bad" role="alert">
            {error}
            <button className="icon-button" onClick={() => setError("")} aria-label="Fechar aviso"><Icon name="close" size={18} /></button>
          </div>
        )}
        {notice && <div className="toast" role="status">{notice}</div>}
      </div>
      {settings && (
        <Settings
          api={api}
          instances={instances}
          me={me}
          busy={!!busy}
          openAccess={open}
          onError={setError}
          onClose={() => setSettings(false)}
          onToggleAI={(i) =>
            i.ai_enabled
              ? setQuestion({
                  title: "Desligar a IA?",
                  text: "Todos os clientes que a IA está atendendo no número " + numberName(i.label) + " vão para a espera, e a equipe precisa responder cada um.",
                  confirm: "Desligar IA",
                  danger: true,
                  action: () => toggleAI(i),
                })
              : toggleAI(i)
          }
        />
      )}
      {question && <Confirm question={question} onClose={() => setQuestion(null)} />}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
