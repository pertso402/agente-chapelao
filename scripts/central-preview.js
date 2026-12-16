"use strict";
// Preview isolado, sem ler .env, conectar serviços reais ou enviar mensagens.
// Abre no mesmo modo da instalação (link direto, perfil "Equipe").
//   npm run build:central && npm run preview:central
const zlib = require("node:zlib");
const { testDatabase, USERS } = require("../tests/database");
const { configuration, IDS } = require("../src/central/config");
const { createApp } = require("../src/central/server");
const PORT = Number(process.env.PORT || 3000);

// "Comprovante" em PNG desenhado aqui mesmo, para ver como uma foto aparece.
function foto(w = 360, h = 480) {
  const linhas = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const barra = y > 120 && y % 48 < 14 && x > 40 && x < w - 60;
      const cor = y < 80 ? [17, 138, 75] : barra ? [190, 198, 208] : [255, 255, 255];
      linhas.set(cor, y * (w * 3 + 1) + 1 + x * 3);
    }
  const bloco = (tipo, dados) => {
    const corpo = Buffer.concat([Buffer.from(tipo), dados]);
    const tam = Buffer.alloc(4), crc = Buffer.alloc(4);
    tam.writeUInt32BE(dados.length);
    crc.writeUInt32BE(zlib.crc32(corpo));
    return Buffer.concat([tam, corpo, crc]);
  };
  const cabecalho = Buffer.alloc(13);
  cabecalho.writeUInt32BE(w, 0);
  cabecalho.writeUInt32BE(h, 4);
  cabecalho.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    bloco("IHDR", cabecalho),
    bloco("IDAT", zlib.deflateSync(linhas)),
    bloco("IEND", Buffer.alloc(0)),
  ]);
}

// [quem, texto, minutos atrás, tipo, status]
const EXEMPLOS = [
  {
    nome: "Maria Oliveira", numero: IDS.primary, estado: "waiting_human", espera: 14,
    motivo: ["order_change", "Cliente quer alterar um pedido já enviado."],
    resumo: "Pediu 1 marmita média e quer tirar a cebola. Alteração ainda não confirmada.",
    falas: [
      ["cliente", "Oi, boa tarde! Queria uma marmita média", 32],
      ["ia", "Boa tarde, Maria! 😊 A média sai por R$ 24,00.\n\nHoje temos:\n• Arroz e feijão\n• Frango assado ou bife acebolado\n• Salada\n\nQual carne você prefere?", 31, "text", "read"],
      ["cliente", "Bife acebolado", 29],
      ["ia", "Anotado! É para entrega ou retirada?", 28, "text", "read"],
      ["cliente", "Retirada", 26],
      ["cliente", "Quero alterar meu pedido. Pode tirar a cebola?", 14],
    ],
  },
  {
    nome: "Camila Costa", numero: IDS.primary, estado: "waiting_human", espera: 5,
    motivo: ["payment_issue", "Cliente relata divergência de pagamento."],
    resumo: "Conferência pendente do comprovante PIX.",
    falas: [
      ["ia", "O total é R$ 35,00. Pode pagar no PIX e me mandar o comprovante por aqui 🙂", 9, "text", "read"],
      ["cliente", "[image]", 6, "image"],
      ["cliente", "Enviei o comprovante, mas o pagamento não aparece.", 5],
    ],
  },
  {
    nome: "João Santos", numero: IDS.secondary, estado: "waiting_human", espera: 1,
    motivo: ["customer_request", "Cliente pediu atendimento humano."],
    falas: [["cliente", "Gostaria de falar com uma pessoa da equipe.", 1]],
  },
  {
    nome: "Pedro Almeida", numero: IDS.primary, estado: "human",
    motivo: ["manual_claim", "Assumido no painel"],
    falas: [
      ["cliente", "Vocês atendem empresa? Somos 12 pessoas", 22],
      ["equipe", "Oi, Pedro! Atendemos sim. Para quais dias da semana?", 19, "text", "read"],
      ["cliente", "Segunda a sexta", 3],
    ],
  },
  {
    nome: "Fernanda Lima", numero: IDS.primary, estado: "human",
    motivo: ["manual_claim", "Assumido no painel"],
    falas: [
      ["cliente", "Meu pedido veio sem o refrigerante", 40],
      ["equipe", "Poxa, Fernanda, desculpa! Já estamos mandando para você.", 36, "text", "delivered"],
      ["equipe", "O motoboy acabou de sair 🛵", 30, "text", "unknown"],
    ],
  },
  ...[
    ["Rafael Souza", "Quanto é a marmita grande?", "A grande sai por R$ 29,00. Quer que eu já anote?", 2],
    ["Juliana Martins", "Rua das Flores, 123", "Anotado! A entrega fica R$ 9,00. Vai pagar no PIX, dinheiro ou cartão?", 7],
    ["🌻", "Tem strogonoff hoje?", "Hoje não temos, mas tem frango assado e bife acebolado!", 18],
    ["Antônio Ferreira", "Obrigado!", "Eu que agradeço, Antônio! Bom almoço 😋", 55],
    ["Beatriz Rocha", "Amanhã vocês abrem?", "Abrimos sim! Das 10h30 às 14h.", 1500],
  ].map(([nome, pergunta, resposta, min], i) => ({
    nome, numero: i === 2 ? IDS.secondary : IDS.primary, estado: "ai",
    falas: [
      // Histórico longo no primeiro, para testar "Ver mensagens anteriores".
      ...(i ? [] : Array.from({ length: 120 }, (_, n) => [n % 2 ? "ia" : "cliente", "Mensagem antiga " + (n + 1), 3000 - n * 5, "text", n % 2 ? "read" : "received"])),
      ["cliente", pergunta, min + 1],
      ["ia", resposta, min, "text", "read"],
    ],
  })),
  {
    nome: "Lucas Pereira", numero: IDS.primary, estado: "closed",
    falas: [["cliente", "Chegou certinho, valeu!", 180], ["equipe", "Boa! Bom apetite 😄", 178, "text", "read"]],
  },
];

(async () => {
  const { pool } = await testDatabase();
  const config = configuration({
    CENTRAL_AUTH_MODE: "open",
    CENTRAL_OPEN_USER_ID: USERS.admin,
  });
  config.origin = "http://localhost:" + PORT;
  const { app } = createApp({
    pool,
    config,
    evolution: {
      state: async () => ({ instance: { state: "open" } }),
      send: async () => ({ key: { id: "demo" } }),
      media: async () => { throw new Error("Anexo demonstrativo."); },
    },
    mediaStore: { retrieve: async () => ({ bytes: foto(), mime: "image/png" }) },
    demo: true,
  });
  await pool.query(
    "update cw_instances set connection_state='open',checked_at=now(),ai_enabled=(id=$1)",
    [IDS.primary],
  );
  const autores = { cliente: "customer", ia: "ai", equipe: "human" };
  for (const [n, c] of EXEMPLOS.entries()) {
    const fone = "554499900" + String(1000 + n * 37);
    const { id } = (
      await pool.query(
        "insert into cw_conversations(restaurant_id,instance_id,chat_jid,customer_name,phone,state,assignee_id,created_at,closed_at) values($1,$2,$3,$4,$5,$6,$7,now()-interval '2 days',case when $6='closed' then now() else null end) returning id",
        [IDS.restaurant, c.numero, fone + "@s.whatsapp.net", c.nome, fone, c.estado, c.estado === "human" ? USERS.admin : null],
      )
    ).rows[0];
    if (c.motivo)
      await pool.query(
        "insert into cw_handoffs(restaurant_id,instance_id,conversation_id,status,reason_code,reason_detail,summary,created_at) values($1,$2,$3,$4,$5,$6,$7,now()-($8*interval '1 minute'))",
        [IDS.restaurant, c.numero, id, c.estado === "human" ? "claimed" : "pending", ...c.motivo, c.resumo || "", c.espera || 0],
      );
    for (const [i, [quem, texto, min, tipo = "text", status = "received"]] of c.falas.entries())
      await pool.query(
        "insert into cw_messages(restaurant_id,instance_id,conversation_id,cycle,direction,author,author_id,provider_id,kind,text,media_key,status,provider_at,created_at) values($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10,$11,now()-($12*interval '1 minute'),now()-($12*interval '1 minute'))",
        [
          IDS.restaurant, c.numero, id, quem === "cliente" ? "in" : "out", autores[quem],
          quem === "equipe" ? USERS.admin : null, "demo-" + n + "-" + i, tipo, texto,
          tipo === "text" ? null : JSON.stringify({ id: "demo" }), status, min,
        ],
      );
  }
  // Sem worker no preview: finge o caminho de entrega para ver os tiques.
  const entrega = setInterval(() => {
    pool
      .query(
        "update cw_messages set status=case status when 'pending' then 'accepted' when 'accepted' then 'delivered' else 'read' end where author='human' and status in ('pending','accepted','delivered') and provider_id is null",
      )
      .catch(() => {});
  }, 2500);
  const server = app.listen(PORT, "127.0.0.1", () =>
    console.log("Demonstração local: " + config.origin + " · dados fictícios · sem serviços reais"),
  );
  process.on("SIGTERM", () => {
    clearInterval(entrega);
    server.close(() => pool.end());
  });
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
