import { useEffect, useRef, useState, type ReactNode } from "react";
import { caption, readResponse, type Message } from "./shared";
import { Icon } from "./icons";

// *negrito* do WhatsApp e links clicáveis (a localização chega como link).
export function RichText({ text }: { text: string }) {
  const parts: ReactNode[] = text
    .split(/(https?:\/\/[^\s<>"]+|\*[^\s*](?:[^*\n]*[^\s*])?\*)/g)
    .map((part, i) => {
      if (i % 2 === 0) return part;
      if (part.startsWith("http"))
        return (
          <a key={i} href={part} target="_blank" rel="noopener noreferrer">
            {part.includes("google.com/maps") ? "Abrir no mapa" : part}
          </a>
        );
      return <strong key={i}>{part.slice(1, -1)}</strong>;
    });
  return <p>{parts}</p>;
}

// Foto, figurinha e áudio abrem sozinhos quando entram na tela; vídeo e
// arquivo esperam o toque, porque podem ser pesados.
export function Media({ message, token }: { message: Message; token: string }) {
  const auto = ["image", "sticker", "audio"].includes(message.kind);
  const [url, setUrl] = useState("");
  const [type, setType] = useState("");
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [problem, setProblem] = useState("");
  const box = useRef<HTMLDivElement | null>(null);
  const started = useRef(false);

  async function load() {
    if (started.current) return;
    started.current = true;
    setState("loading");
    try {
      const r = await fetch("/api/messages/" + message.id + "/media", {
        headers: { Authorization: "Bearer " + token },
      });
      if (!r.ok) {
        const body = await readResponse(r);
        throw new Error(body.error);
      }
      const blob = await r.blob();
      setType(blob.type);
      setUrl(URL.createObjectURL(blob));
      setState("idle");
    } catch (e) {
      started.current = false;
      setProblem((e as Error).message || "Não foi possível abrir.");
      setState("error");
    }
  }
  useEffect(() => {
    if (!auto || !box.current) return;
    const seen = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        seen.disconnect();
        load();
      }
    });
    seen.observe(box.current);
    return () => seen.disconnect();
  }, []);
  useEffect(
    () => () => {
      if (url) URL.revokeObjectURL(url);
    },
    [url],
  );

  let content: ReactNode;
  if (url && type.startsWith("image/"))
    content = (
      <a href={url} target="_blank" rel="noreferrer" title="Ver em tamanho maior">
        <img
          className={message.kind === "sticker" ? "sticker" : "photo"}
          src={url}
          alt={caption(message.kind, message.text) || "Foto da conversa"}
        />
      </a>
    );
  else if (url && type.startsWith("audio/")) content = <audio controls src={url} />;
  else if (url)
    content = (
      <a className="media-button" href={url} download="arquivo">
        <Icon name="file" size={18} /> Baixar arquivo
      </a>
    );
  else if (auto && state !== "error")
    content = <div className={"media-wait " + message.kind} aria-label="Carregando" />;
  else
    content = (
      <button type="button" className="media-button" disabled={state === "loading"} onClick={load} title={problem}>
        <Icon name="file" size={18} />
        {state === "loading"
          ? "Abrindo…"
          : state === "error"
            ? "Não abriu. Tentar de novo"
            : message.kind === "video"
              ? "Abrir vídeo"
              : "Abrir arquivo"}
      </button>
    );
  return (
    <div className="media" ref={box}>
      {content}
    </div>
  );
}
