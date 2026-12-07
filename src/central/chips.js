"use strict";
// ─── CHIPS NOVOS SEM MEXER NO CÓDIGO (07/12) ─────────────────────────────────
// Os dois chips originais (principal e "chapelao") estão em config.js, cada um
// com chave e segredo próprios em variável de ambiente. Os próximos chips vêm
// do banco: basta uma linha em cw_instances com o nome da instância na
// Evolution. Para eles:
//   - a chave é a EVOLUTION_GLOBAL_KEY (a chave mestra da Evolution);
//   - o segredo do webhook é derivado dela + o id do chip, então não precisa
//     de variável nova por chip;
//   - o webhook da instância é apontado pra cá sozinho.
// Sem EVOLUTION_GLOBAL_KEY nada disso liga, e a central segue só com os dois.
const { createHmac } = require("node:crypto");

const EVENTOS = ["MESSAGES_UPSERT", "MESSAGES_UPDATE", "SEND_MESSAGE", "CONNECTION_UPDATE"];

function segredoDoChip(chaveGlobal, id) {
  return createHmac("sha256", chaveGlobal).update("webhook:" + id).digest("hex");
}

function urlDoWebhook(config, id) {
  return config.origin.replace(/\/$/, "") + "/api/webhooks/evolution/" + id;
}

// Acrescenta em config.instances (o MESMO array que o webhook e o worker
// consultam) os chips do banco que ainda não estão lá. Devolve os novos.
async function carregarChips(pool, config, env = process.env) {
  const chave = env.EVOLUTION_GLOBAL_KEY;
  if (!chave) return [];
  const { rows } = await pool.query(
    "select id, provider_name, label from cw_instances where restaurant_id=$1 order by provider_name",
    [config.restaurantId],
  );
  const novos = [];
  for (const r of rows) {
    if (config.instances.some((i) => i.id === r.id)) continue;
    const chip = {
      id: r.id,
      name: r.provider_name,
      label: r.label || r.provider_name,
      key: chave,
      webhookSecret: segredoDoChip(chave, r.id),
      doBanco: true,
    };
    config.instances.push(chip);
    novos.push(chip);
  }
  return novos;
}

// Aponta o webhook do chip pra central. Só pra chips do banco: os dois
// originais já estão configurados e não são tocados.
async function configurarWebhook(config, chip, transport = fetch) {
  const base = config.evolutionUrl.replace(/\/$/, "");
  const nome = encodeURIComponent(chip.name);
  const url = urlDoWebhook(config, chip.id);
  const headers = { apikey: chip.key, "Content-Type": "application/json" };

  const atual = await transport(base + "/webhook/find/" + nome, { headers, signal: AbortSignal.timeout(10000) })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  if (atual?.enabled && atual?.url === url) return { ok: true, jaEstava: true };

  const resp = await transport(base + "/webhook/set/" + nome, {
    method: "POST",
    headers,
    body: JSON.stringify({
      webhook: {
        enabled: true,
        url,
        headers: { "X-Webhook-Secret": chip.webhookSecret },
        byEvents: false,
        base64: false,
        events: EVENTOS,
      },
    }),
    signal: AbortSignal.timeout(10000),
  });
  return { ok: resp.ok, status: resp.status };
}

// Carrega agora e de minuto em minuto: chip cadastrado no banco passa a ser
// atendido sem reiniciar nada.
function manterChipsAtualizados(pool, config, { env = process.env, transport = fetch, intervaloMs = 60000 } = {}) {
  if (!env.EVOLUTION_GLOBAL_KEY) return () => {};
  const rodar = async () => {
    try {
      for (const chip of await carregarChips(pool, config, env)) {
        const r = await configurarWebhook(config, chip, transport).catch((e) => ({ ok: false, erro: e.message }));
        console.log(JSON.stringify({ event: "central.chip_carregado", chip: chip.name, webhook: r }));
      }
    } catch {
      console.error('{"event":"central.chips_falhou"}');
    }
  };
  rodar();
  const timer = setInterval(rodar, intervaloMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

module.exports = { carregarChips, configurarWebhook, manterChipsAtualizados, segredoDoChip, urlDoWebhook };
