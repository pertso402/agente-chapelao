'use strict';

const { createClient } = require('@supabase/supabase-js');
const ws = require('ws');
const { normalizar, parseItens, avaliarRascunho, calcularSubtotal, calcularTotais } = require('../utils/pedido');
const { hojeLocal, money } = require('../config');
const logger = require('../logger');
const legacyContext = require('../central/legacy-context');

const sb = createClient(
  process.env.SUPA_URL,
  process.env.SUPA_SERVICE_KEY,
  { realtime: { transport: ws } }
);

// ─── HISTÓRICO DE CONVERSA ────────────────────────────────────────────────────

// ATENÇÃO ao ORDER + LIMIT: ordenar crescente e limitar traz as mensagens mais
// ANTIGAS da conversa, não as últimas. Cliente que já conversou mais de `limite`
// vezes fazia o agente reler o começo do histórico (de dias atrás) achando que
// era a conversa de agora — foi assim que ele mandou "confira seu pedido" com
// itens de ontem pra quem já tinha recebido a marmita. Por isso: busca DESC
// (as mais recentes) e só depois inverte pra ordem cronológica.
async function carregarHistorico(telefone, limite = 16) {
  const scope = legacyContext.current();
  if (scope) return scope.history.slice(-limite);
  const { data, error } = await sb
    .from('n8n_chat_histories')
    .select('message, created_at')
    .eq('session_id', telefone)
    .order('created_at', { ascending: false })
    .limit(limite);

  if (error) throw new Error(`Supabase/carregarHistorico: ${error.message}`);

  return (data || [])
    .slice()
    .reverse()
    .map(row => {
      try { return typeof row.message === 'string' ? JSON.parse(row.message) : row.message; }
      catch { return null; }
    })
    .filter(m => m && m.role && m.content);
}

async function salvarMensagem(telefone, role, content, metadata = {}) {
  const scope = legacyContext.current();
  if (scope) {
    await scope.recordHistory(role, content);
    if (role === 'assistant') return; // The dispatcher records assistant text only after provider acceptance.
  }
  const { error } = await sb.from('n8n_chat_histories').insert({
    session_id: telefone,
    message: JSON.stringify({ role, content, ts: Date.now(), central_message_id: metadata.centralMessageId || scope?.currentMessageId || undefined }),
  });
  if (error) throw new Error(`Supabase/salvarMensagem: ${error.message}`);
}

// ─── RASCUNHO DO PEDIDO ───────────────────────────────────────────────────────
// Fonte da verdade do estado do pedido. A etapa é SEMPRE recalculada pelo código.

// Rascunho é do DIA. O cardápio muda todo dia, então um rascunho que sobrou de
// ontem não é "pedido em andamento": as carnes escolhidas nem estão mais no
// buffet. Deixar essa linha viva fazia o agente retomar no dia seguinte um
// pedido que o cliente já tinha recebido ("já estou com sua marmita anotada").
async function carregarRascunho(telefone) {
  const { data } = await sb
    .from('pedido_rascunho')
    .select('*')
    .eq('telefone', telefone)
    .maybeSingle();
  if (!data) return null;

  if (data.dia && data.dia !== hojeLocal()) {
    await limparRascunho(telefone).catch(() => {});
    logger.info('rascunho/expirado', 'Rascunho de outro dia descartado', {
      telefone, dia_do_rascunho: data.dia, hoje: hojeLocal(), etapa: data.etapa_atual,
    });
    return null;
  }
  return data;
}

// Merge parcial de baixo nível: nunca apaga campo que não veio.
async function salvarRascunho(telefone, campos) {
  const update = { ...campos, updated_at: new Date().toISOString() };

  const { data: existing } = await sb
    .from('pedido_rascunho')
    .select('telefone')
    .eq('telefone', telefone)
    .maybeSingle();

  if (existing) {
    const { error } = await sb.from('pedido_rascunho').update(update).eq('telefone', telefone);
    if (error) throw new Error(`Supabase/salvarRascunho(update): ${error.message}`);
  } else {
    // `dia` só é gravado no INSERT: no UPDATE ele tem que continuar apontando
    // pro dia em que o rascunho nasceu, senão a mensagem de amanhã "rejuvenesce"
    // o rascunho de hoje e a expiração nunca dispara.
    const { error } = await sb.from('pedido_rascunho').insert({ telefone, dia: hojeLocal(), ...update });
    if (error) throw new Error(`Supabase/salvarRascunho(insert): ${error.message}`);
  }
}

// Atualiza campos de rastreio SÓ SE o rascunho já existir — nunca cria um novo.
// Diferente de salvarRascunho (upsert): usado depois de RESPONDER ao cliente,
// onde criar um rascunho do zero seria ressuscitar um pedido que acabou de
// ser finalizado e apagado por limparRascunho — causava follow-up disparar
// pra cliente que já tinha fechado o pedido.
async function stamparRascunho(telefone, campos) {
  const { error } = await sb
    .from('pedido_rascunho')
    .update({ ...campos, updated_at: new Date().toISOString() })
    .eq('telefone', telefone);
  if (error) throw new Error(`Supabase/stamparRascunho: ${error.message}`);
}

// Alto nível: merge campos + valida itens + RECALCULA etapa determinística.
// Retorna { rascunho, avaliacao, naoEncontrados }.
async function atualizarRascunho(telefone, campos) {
  const atual = (await carregarRascunho(telefone)) || {};

  let naoEncontrados = [];
  let avisos = [];
  const merge = { ...campos };

  // Se vierem itens, valida contra o catálogo (preço REAL, nome canônico)
  if (campos.itens !== undefined) {
    const { itens, naoEncontrados: nf, avisos: av } = await validarItens(campos.itens);
    merge.itens = JSON.stringify(itens);
    naoEncontrados = nf;
    avisos = av;
  }

  // Brinde passa pela MESMA validação de catálogo: assim a LLM não consegue
  // inventar um item de cortesia que não existe no cardápio.
  if (campos.itens_brinde !== undefined) {
    const { itens: brindes, naoEncontrados: nfb, avisos: avb } = await validarItens(campos.itens_brinde);
    merge.itens_brinde = JSON.stringify(brindes);
    naoEncontrados = naoEncontrados.concat(nfb);
    avisos = avisos.concat(avb);
  }

  // Endereço ou pagamento mudou depois da entrega automática: recalcula.
  Object.assign(merge, camposQueZeramTaxa(atual, campos) || {});

  // Estado consolidado (atual + novos campos) para avaliar
  const consolidado = { ...atual, ...merge };
  const avaliacao = avaliarRascunho(consolidado);

  // Código decide a etapa — a LLM nunca seta isso
  merge.etapa_atual = avaliacao.etapa;

  // Quando o carrinho mudou pela última vez. É o que permite saber se um
  // pedido gravado depois (pela equipe no painel) já atendeu este carrinho —
  // ver carrinhoJaVirouPedido.
  if (campos.itens !== undefined) merge.itens_atualizados_em = new Date().toISOString();

  await salvarRascunho(telefone, merge);

  const rascunho = await carregarRascunho(telefone);
  return { rascunho, avaliacao, naoEncontrados, avisos };
}

async function limparRascunho(telefone) {
  await sb.from('pedido_rascunho').delete().eq('telefone', telefone);
}

// Trava atômica pra confirmação: só UMA chamada concorrente consegue passar
// etapa_atual de 'aguardando_confirmacao' pra 'processando' (o UPDATE...WHERE
// é atômico no Postgres). Duas mensagens "sim" quase simultâneas (double-tap,
// retry do WhatsApp) não criam dois pedidos — a segunda simplesmente perde
// a corrida e recebe travou=false.
async function tentarIniciarConfirmacao(telefone) {
  const { data, error } = await sb
    .from('pedido_rascunho')
    .update({ etapa_atual: 'processando', updated_at: new Date().toISOString() })
    .eq('telefone', telefone)
    .eq('etapa_atual', 'aguardando_confirmacao')
    .select('telefone');
  if (error) throw new Error(`Supabase/tentarIniciarConfirmacao: ${error.message}`);
  return (data || []).length > 0;
}

// Mesma trava atômica, do outro lado do PIX: passa de 'aguardando_pix' para
// 'processando' e devolve o rascunho. No PIX o pedido só é criado quando o
// comprovante chega, então DUAS imagens quase simultâneas (cliente que manda o
// print duas vezes, retry do WhatsApp) criariam dois pedidos iguais. Só a
// primeira ganha a corrida.
async function tentarIniciarPagamento(telefone) {
  const { data, error } = await sb
    .from('pedido_rascunho')
    .update({ etapa_atual: 'processando', updated_at: new Date().toISOString() })
    .eq('telefone', telefone)
    .eq('etapa_atual', 'aguardando_pix')
    .select('*');
  if (error) throw new Error(`Supabase/tentarIniciarPagamento: ${error.message}`);
  return (data || [])[0] || null;
}

// ─── POLLER: FOLLOW-UP E WATCHDOG ─────────────────────────────────────────────
// UPDATE...RETURNING atômico (supabase-js faz isso num único round-trip via
// PostgREST) — evita a corrida de "SELECT candidatos → depois agir → depois
// marcar", onde uma mensagem nova do cliente podia chegar no meio e o
// follow-up sair por cima, redundante.

// Lista positiva (não negativa) das etapas em que o pedido AINDA está sendo
// montado — nunca dispara follow-up depois que o pedido já foi confirmado,
// nem em 'aguardando_pix' (cliente já disse SIM, só falta mandar o
// comprovante) nem em 'processando' (transação em andamento).
const ETAPAS_PEDIDO_ABERTO = ['inicio', 'coletando_itens', 'coletando_dados', 'aguardando_confirmacao'];

async function reivindicarFollowups(silencioMs) {
  const limite = new Date(Date.now() - silencioMs).toISOString();
  const { data, error } = await sb
    .from('pedido_rascunho')
    .update({ followup_enviado: true })
    .eq('followup_enviado', false)
    .eq('ultima_msg_role', 'assistant')
    .in('etapa_atual', ETAPAS_PEDIDO_ABERTO)
    // Só rascunho de HOJE: sem isso, uma conversa encerrada ontem (inclusive a
    // resposta automática de "estamos fechados") virava follow-up na manhã
    // seguinte, retomando um pedido que já tinha sido entregue.
    .eq('dia', hojeLocal())
    .lte('ultima_msg_em', limite)
    .select('*');
  if (error) throw new Error(`Supabase/reivindicarFollowups: ${error.message}`);
  return data || [];
}

// Rascunhos presos em 'processando' há muito tempo (processo pode ter morrido
// no meio de confirmarPedido, entre a trava atômica e o final de
// criarPedidoCompleto). NÃO tenta recriar o pedido sozinho — risco de
// duplicar se criarPedidoCompleto já tinha terminado. Só alerta pro dono agir.
async function reivindicarTravados(travadoMs) {
  const limite = new Date(Date.now() - travadoMs).toISOString();
  const { data, error } = await sb
    .from('pedido_rascunho')
    .update({ alerta_travado_enviado: true })
    .eq('etapa_atual', 'processando')
    .eq('alerta_travado_enviado', false)
    .lte('updated_at', limite)
    .select('*');
  if (error) throw new Error(`Supabase/reivindicarTravados: ${error.message}`);
  return data || [];
}

// ─── PAUSA DE ATENDIMENTO (atendente humano assumiu) ─────────────────────────

async function verificarPausa(telefone) {
  const scope = legacyContext.current();
  if (scope) return Boolean(scope.handoffReason);
  if (process.env.CENTRAL_FULL_AGENT === 'true') {
    const paused = await require('../central/full-agent').backgroundPaused(telefone);
    if (paused !== null) return paused;
  }
  const tel = String(telefone).replace(/\D/g, '');
  const { data } = await sb
    .from('agente_pausas')
    .select('pausado_ate')
    .eq('telefone', tel)
    .maybeSingle();
  if (!data?.pausado_ate) return false;
  return new Date(data.pausado_ate).getTime() > Date.now();
}

async function pausarAtendimento(telefone, ms, motivo) {
  const scope = legacyContext.current();
  if (scope) { scope.requestHandoff(motivo); return; }
  if (process.env.CENTRAL_FULL_AGENT === 'true') {
    await require('../central/full-agent').backgroundHandoff(telefone, motivo);
  }
  const tel = String(telefone).replace(/\D/g, '');
  const pausadoAte = new Date(Date.now() + ms).toISOString();
  const { error } = await sb
    .from('agente_pausas')
    .upsert({ telefone: tel, pausado_ate: pausadoAte, motivo: motivo || null }, { onConflict: 'telefone' });
  if (error) throw new Error(`Supabase/pausarAtendimento: ${error.message}`);
}

// Libera o atendimento automático imediatamente (não espera o timeout da
// pausa). Usado quando o atendente marca o alerta como resolvido no painel.
async function retomarAtendimento(telefone) {
  const tel = String(telefone).replace(/\D/g, '');
  const { error } = await sb.from('agente_pausas').delete().eq('telefone', tel);
  if (error) throw new Error(`Supabase/retomarAtendimento: ${error.message}`);
}

// ─── ALERTA DE ATENDIMENTO HUMANO ─────────────────────────────────────────────
// A IA chama isso quando não sabe responder, tem dúvida real, ou o cliente
// reclama de algo que ela não resolve sozinha. Aparece no painel (com som)
// pro atendente assumir a conversa.

// Alerta sozinho NÃO tira a conversa da IA, como no agente original: o pedido
// de taxa abre alerta e o agente precisa continuar livre pra entregar o valor
// quando alguém digitar no painel. Quem tira da IA é pausarAtendimento, que o
// chamar_atendente sempre chama junto.
async function criarAlertaAtendimento(telefone, nomeCliente, motivo) {
  const tel = String(telefone).replace(/\D/g, '');
  const { error } = await sb
    .from('atendimento_alertas')
    .insert({ telefone: tel, nome_cliente: nomeCliente || null, motivo, status: 'aberto' });
  if (error) throw new Error(`Supabase/criarAlertaAtendimento: ${error.message}`);
}

// ─── PRODUTOS / CARDÁPIO ──────────────────────────────────────────────────────

async function buscarProdutos() {
  const { data, error } = await sb
    .from('produtos')
    .select('id, nome, categoria, preco, preco_promocional, preco_delivery, descricao, disponivel')
    .eq('disponivel', true)
    .order('categoria')
    .order('nome');
  if (error) throw new Error(`Supabase/buscarProdutos: ${error.message}`);
  return data || [];
}

// Todo pedido feito por este agente é delivery/retirada (nunca balcão), então
// preco_delivery (quando configurado) tem prioridade sobre o preço de balcão.
// Promocional continua valendo em qualquer canal.
function precoFinal(p) {
  if (p.preco_promocional != null) return Number(p.preco_promocional);
  if (p.preco_delivery != null) return Number(p.preco_delivery);
  return Number(p.preco);
}

// ─── COMBOS ───────────────────────────────────────────────────────────────────
// O combo tem preço fechado (não é a soma dos itens) e um teto de entrega que a
// casa absorve. A composição vem de combo_itens, com FK pra produtos: é daqui
// que o pedido é montado, nunca do que a LLM entendeu por "coca mini".
async function buscarCombos() {
  const { data, error } = await sb
    .from('combos')
    .select('id, slug, nome, preco, subsidio_frete_max, ordem_exibicao, combo_itens(quantidade, papel, rotulo_singular, rotulo_plural, produtos(id, nome))')
    .eq('ativo', true)
    .order('ordem_exibicao');
  if (error) throw new Error(`Supabase.buscarCombos: ${error.message}`);

  const ORDEM_PAPEL = ['marmita', 'sobremesa', 'bebida'];

  return (data || []).map(c => ({
    ...c,
    preco: Number(c.preco),
    subsidio_frete_max: Number(c.subsidio_frete_max),
    itens: (c.combo_itens || [])
      .map(ci => ({
        produto_id: ci.produtos?.id,
        // nome = o que o SISTEMA usa pra montar o pedido (tem que bater com produtos.nome).
        // rotulo = o que o CLIENTE lê. Os dois nunca se misturam.
        nome: (ci.produtos?.nome || '').trim(),
        rotulo: ci.quantidade > 1
          ? (ci.rotulo_plural || ci.rotulo_singular || (ci.produtos?.nome || '').trim())
          : (ci.rotulo_singular || (ci.produtos?.nome || '').trim()),
        quantidade: ci.quantidade,
        papel: ci.papel,
      }))
      .sort((a, b) => ORDEM_PAPEL.indexOf(a.papel) - ORDEM_PAPEL.indexOf(b.papel)),
  }));
}

// O rascunho guarda só o combo_id; toda precificação precisa do combo inteiro
// (preço fechado + teto de subsídio). Resolver sempre pelo banco, e não por um
// combo cacheado no rascunho, mantém a regra de repreçar a partir da fonte.
async function buscarComboPorId(comboId) {
  if (!comboId) return null;
  return (await buscarCombos()).find(c => c.id === comboId) || null;
}

// Fórmula única de entrega, a mesma do banco (combo_frete_cliente): sem combo o
// subsídio é zero, então avulso paga a entrega inteira pelo mesmo caminho — não
// existe um "if avulso" separado que possa divergir.
function freteCliente(freteCalculado, subsidioFreteMax = 0) {
  return money(Math.max(0, Number(freteCalculado || 0) - Number(subsidioFreteMax || 0)));
}

const MAX_CARNES_MARMITEX = 2;
const MAX_ACOMPANHAMENTOS_MARMITEX = 6;

// Valida itens contra o catálogo: preço real, nome canônico, produto_id.
// Itens sem correspondência voltam em naoEncontrados (não são salvos).
// Salada é o único acompanhamento que não depende do cardápio do dia: a casa
// tem todo dia. Casa por pedaço do nome pra aceitar como o cliente escreve —
// "salada", "salada verde", "saladinha", "só uma salada".
function ehSalada(nome) {
  return /salad/.test(normalizar(nome));
}

// Pra itens de Marmitex, também valida carnes/acompanhamentos escolhidos
// contra o que está disponível HOJE e aplica o limite de 2 carnes / 6
// acompanhamentos — nunca confia só no que a LLM mandou. Avisos de corte
// voltam em avisos, pra o agente informar o cliente (não trunca em silêncio).
async function validarItens(itensInput) {
  const produtos = await buscarProdutos();
  const itens = [];
  const naoEncontrados = [];
  const avisos = [];
  let itensDoDiaCache; // carrega só se algum item de Marmitex precisar

  for (const item of parseItens(itensInput)) {
    const alvo = normalizar(item.nome);
    if (!alvo) continue;

    let prod = produtos.find(p => normalizar(p.nome) === alvo);
    if (!prod) {
      prod = produtos.find(p => {
        const pn = normalizar(p.nome);
        return pn.includes(alvo) || alvo.includes(pn);
      });
    }

    if (!prod) {
      naoEncontrados.push(item.nome);
      continue;
    }

    const itemValidado = {
      produto_id: prod.id,
      nome: prod.nome.trim(),
      quantidade: Math.max(1, Number(item.quantidade) || 1),
      preco_unitario: precoFinal(prod),
      observacao: item.observacao ? String(item.observacao).trim() : null,
    };

    const ehMarmitex = (prod.categoria || '').trim() === 'Marmitex';
    if (ehMarmitex && (item.carnes?.length || item.acompanhamentos?.length)) {
      if (itensDoDiaCache === undefined) itensDoDiaCache = await buscarItensDoDia();
      const permitidosCarne = (itensDoDiaCache?.carne || []).map(normalizar);
      const permitidosAcomp = [...(itensDoDiaCache?.base || []), ...(itensDoDiaCache?.acompanhamento || [])].map(normalizar);

      const carnesPedidas = item.carnes || [];
      const acompPedidos = item.acompanhamentos || [];

      // Salada tem TODO dia, esteja ou não marcada no cardápio do dia. Sem
      // esta exceção o pedido de salada era descartado aqui em silêncio: o
      // agente dizia "incluí" e a cozinha nunca via, porque "Salada" não
      // estava na lista marcada no painel.
      const acompValido = (a) => permitidosAcomp.includes(normalizar(a)) || ehSalada(a);

      const carnesValidas = carnesPedidas.filter(c => permitidosCarne.includes(normalizar(c)));
      const acompValidos = acompPedidos.filter(acompValido);

      const carnesForaDoDia = carnesPedidas.filter(c => !permitidosCarne.includes(normalizar(c)));
      const acompForaDoDia = acompPedidos.filter(a => !acompValido(a));
      if (carnesForaDoDia.length) avisos.push(`Carnes fora do cardápio de hoje (ignoradas): ${carnesForaDoDia.join(', ')}`);
      if (acompForaDoDia.length) avisos.push(`Acompanhamentos fora do cardápio de hoje (ignorados): ${acompForaDoDia.join(', ')}`);

      const carnesFinal = carnesValidas.slice(0, MAX_CARNES_MARMITEX);
      const acompFinal = acompValidos.slice(0, MAX_ACOMPANHAMENTOS_MARMITEX);
      if (carnesValidas.length > MAX_CARNES_MARMITEX) {
        avisos.push(`Cliente pediu ${carnesValidas.length} carnes, máximo é ${MAX_CARNES_MARMITEX} — mantidas só: ${carnesFinal.join(', ')}. Avise o cliente e pergunte se essas estão OK.`);
      }
      if (acompValidos.length > MAX_ACOMPANHAMENTOS_MARMITEX) {
        avisos.push(`Cliente pediu ${acompValidos.length} acompanhamentos, máximo é ${MAX_ACOMPANHAMENTOS_MARMITEX} — mantidos só: ${acompFinal.join(', ')}. Avise o cliente e pergunte se esses estão OK.`);
      }

      const partes = [];
      if (carnesFinal.length) partes.push(`Carnes: ${carnesFinal.join(', ')}`);
      if (acompFinal.length) partes.push(`Acompanhamentos: ${acompFinal.join(', ')}`);
      // A montagem vai junto com o pedido do cliente pra esse item, não no
      // lugar dele: "costela bem magra, sem gordura" (Gustavo, 24/10) e "bife
      // bem torradinho" (Guilherme, 20/10) sumiam aqui e a cozinha nunca via.
      if (partes.length) {
        itemValidado.observacao = [partes.join(' | '), itemValidado.observacao].filter(Boolean).join(' | ');
      }
    }

    itens.push(itemValidado);
  }

  return { itens, naoEncontrados, avisos };
}

// Itens do dia (carnes/base/acompanhamentos) — a MESMA fonte que o ERP usa na
// tela de Porcionamento ("Itens do dia"). Se hoje ainda não foi configurado,
// cai pro último dia configurado (mesma regra de fallback do ERP), pra nunca
// informar o cardápio errado nem ficar sem resposta.
async function buscarItensDoDia() {
  // Data no fuso do restaurante, não em UTC: das 21h à meia-noite o
  // toISOString() já apontava para o dia seguinte e trazia o cardápio errado.
  const hoje = hojeLocal();

  let { data: rows, error } = await sb
    .from('itens_do_dia')
    .select('inventory_item_id, ativo')
    .eq('data', hoje);
  if (error) throw new Error(`Supabase/buscarItensDoDia(hoje): ${error.message}`);

  if (!rows || !rows.length) {
    const { data: ultimaData, error: eData } = await sb
      .from('itens_do_dia')
      .select('data')
      .lt('data', hoje)
      .order('data', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (eData) throw new Error(`Supabase/buscarItensDoDia(ultimaData): ${eData.message}`);

    if (ultimaData) {
      const r2 = await sb.from('itens_do_dia').select('inventory_item_id, ativo').eq('data', ultimaData.data);
      if (r2.error) throw new Error(`Supabase/buscarItensDoDia(fallback): ${r2.error.message}`);
      rows = r2.data;
    }
  }

  const ativos = (rows || []).filter(r => r.ativo).map(r => r.inventory_item_id);
  if (!ativos.length) return null;

  const { data: itens, error: eItens } = await sb
    .from('inventory_items')
    .select('nome, porc_categoria')
    .in('id', ativos)
    .eq('porc_ativo', true)
    .eq('ativo', true);
  if (eItens) throw new Error(`Supabase/buscarItensDoDia(itens): ${eItens.message}`);
  if (!itens || !itens.length) return null;

  const porCategoria = { carne: [], base: [], acompanhamento: [] };
  for (const i of itens) {
    if (porCategoria[i.porc_categoria]) porCategoria[i.porc_categoria].push(i.nome.trim());
  }
  return porCategoria;
}

// ─── VÍDEO DO BUFFET DE HOJE ──────────────────────────────────────────────────
// A equipe grava o buffet montado e sobe pelo painel todo dia (tabela
// midia_do_dia + bucket público buffet-videos). Quando o cliente pergunta o
// cardápio, ver a comida vale mais que ler a lista.
async function buscarVideoBuffet() {
  const { data, error } = await sb
    .from('midia_do_dia')
    .select('video_url, tipo, data')
    .eq('data', hojeLocal())
    .eq('ativo', true)
    .maybeSingle();

  if (error) throw new Error(`Supabase/buscarVideoBuffet: ${error.message}`);
  if (!data?.video_url) return null;
  return { url: data.video_url, tipo: data.tipo === 'image' ? 'image' : 'video' };
}

// ─── TAXA DE ENTREGA ──────────────────────────────────────────────────────────
// O sistema calcula pela distância (ver ENTREGA AUTOMÁTICA, mais abaixo).
// Quando o mapa não resolve, volta o caminho manual: o agente pede, alguém
// digita no painel, o agente avisa o cliente. Sem resposta a tempo, entra o
// valor padrão.

// Marca que o pedido está esperando alguém calcular. Atômico: o UPDATE só
// pega quem ainda NÃO pediu, então duas mensagens do cliente chegando juntas
// não criam dois alertas no painel para a mesma pessoa.
async function solicitarTaxaEntrega(telefone) {
  const { data, error } = await sb
    .from('pedido_rascunho')
    .update({ taxa_status: 'pendente', taxa_solicitada_em: new Date().toISOString() })
    .eq('telefone', telefone)
    .is('taxa_entrega', null)
    .is('taxa_solicitada_em', null)
    .select('telefone');

  if (error) throw new Error(`Supabase/solicitarTaxaEntrega: ${error.message}`);
  return (data || []).length > 0; // true = este chamado foi quem abriu o pedido
}

// Decide, a partir do ESTADO do rascunho, se o cálculo da entrega precisa ser
// aberto — e abre. Existe porque o gatilho morava dentro de salvar_dados_pedido,
// e isso tinha dois furos que custaram uma venda real (Cida, 30/09):
//
//   1. A captura determinística grava forma_pagamento e tipo_entrega FORA da
//      tool. Quando ela completa o último campo que faltava, a LLM não tem mais
//      o que salvar, não chama a tool, e o pedido de taxa nunca é aberto. Foi
//      exatamente isso: ela respondeu "No PIX, qual o valor?", o código gravou
//      o pix, e o painel nunca soube que havia uma entrega pra calcular.
//   2. O erro era engolido por `.catch(() => false)` e a LLM era instruída a
//      dizer "a equipe já está calculando" de qualquer jeito — inclusive quando
//      nada tinha sido aberto. Por isso o agente repetia com tanta confiança
//      que já voltava com o valor.
//
// Agora o gatilho depende do ESTADO, não de qual caminho gravou o campo, e o
// resultado é devolvido por extenso pra quem chamou poder falar a verdade.
async function garantirPedidoDeTaxa(rascunho) {
  if (!rascunho || rascunho.tipo_entrega !== 'delivery') return { estado: 'nao_e_entrega' };
  if (rascunho.taxa_entrega != null) return { estado: 'ja_tem_taxa' };

  const falta = [];
  if (!rascunho.endereco) falta.push('endereço completo');
  if (!rascunho.forma_pagamento) falta.push('forma de pagamento');
  if (falta.length) return { estado: 'falta_dado', falta };

  if (rascunho.taxa_solicitada_em) return { estado: 'ja_pedido' };

  // ── Primeiro o sistema tenta sozinho, pela distância ──────────────────────
  // Só se ele não conseguir (sem chave do Google, endereço que o mapa não
  // acha com precisão, longe demais) é que a equipe é chamada, como antes.
  const auto = await calcularEntregaAutomatica(rascunho);
  if (auto.ok) {
    const gravou = await gravarTaxaAutomatica(rascunho.telefone, auto);
    if (gravou) return { estado: 'calculada', taxa: auto.taxa, detalhe: auto };
    // Outra mensagem do mesmo cliente gravou primeiro: o valor já está lá.
    return { estado: 'ja_tem_taxa' };
  }
  // Rua sem número: quem resolve é o cliente, não a equipe. Abrir o cálculo
  // manual aqui só faria alguém da cozinha adivinhar a casa.
  if (auto.motivo === 'sem_numero' && !/\bs\/?n\b|sem n[uú]mero/i.test(rascunho.endereco)) {
    return { estado: 'endereco_incompleto' };
  }
  if (auto.motivo !== 'desligado') {
    logger.warn('taxa/automatica-nao-deu', `Entrega vai pra equipe: ${auto.motivo}`, {
      telefone: rascunho.telefone, motivo: auto.motivo, erro: auto.erro, km: auto.km,
    });
  }

  try {
    const abriu = await solicitarTaxaEntrega(rascunho.telefone);
    if (!abriu) return { estado: 'ja_pedido' };

    // O alerta é o que faz o pedido APARECER no painel. Se ele falhar, o
    // cálculo fica aberto sem ninguém saber — então não se engole também.
    // A trava de tempo que já existe aplica a taxa padrão e destrava o cliente,
    // em vez de deixá-lo esperando pra sempre.
    const porque = MOTIVO_MANUAL[auto.motivo] ? ` [${MOTIVO_MANUAL[auto.motivo]}${auto.km ? `: ${auto.km} km` : ''}]` : '';
    await criarAlertaAtendimento(
      rascunho.telefone,
      rascunho.nome_cliente,
      `TAXA DE ENTREGA: calcular para ${rascunho.endereco} (pagamento: ${rascunho.forma_pagamento}) e digitar o valor no painel.${porque}`
    );
    return { estado: 'aberto' };
  } catch (err) {
    logger.error('taxa/pedido-falhou', err.message, {
      telefone: rascunho.telefone, endereco: rascunho.endereco, stack: err.stack,
    });
    return { estado: 'falhou', erro: err.message };
  }
}

// Chamado pelo painel quando alguém digita o valor. Também usado pelo próprio
// agente quando o tempo estoura (aí com origem 'padrao').
async function definirTaxaEntrega(telefone, valor, origem = 'definida') {
  const { data, error } = await sb
    .from('pedido_rascunho')
    .update({ taxa_entrega: money(valor), taxa_status: origem })
    .eq('telefone', String(telefone).replace(/\D/g, ''))
    .select('telefone, taxa_entrega');

  if (error) throw new Error(`Supabase/definirTaxaEntrega: ${error.message}`);
  return (data || [])[0] || null;
}

// Rascunhos com taxa resolvida mas cliente ainda não avisado. O claim é
// atômico (marca taxa_avisada_em antes de mandar) pra não avisar duas vezes se
// dois ciclos do poller se cruzarem.
async function reivindicarAvisosDeTaxa() {
  const { data, error } = await sb
    .from('pedido_rascunho')
    .update({ taxa_avisada_em: new Date().toISOString() })
    .in('taxa_status', ['definida', 'padrao'])
    .not('taxa_entrega', 'is', null)
    .is('taxa_avisada_em', null)
    .select('*');

  if (error) throw new Error(`Supabase/reivindicarAvisosDeTaxa: ${error.message}`);
  return data || [];
}

// Quem pediu a taxa e ninguém respondeu dentro do tempo limite.
async function buscarTaxasEstouradas(timeoutMs) {
  const limite = new Date(Date.now() - timeoutMs).toISOString();
  const { data, error } = await sb
    .from('pedido_rascunho')
    .select('*')
    .eq('taxa_status', 'pendente')
    .is('taxa_entrega', null)
    .lte('taxa_solicitada_em', limite);

  if (error) throw new Error(`Supabase/buscarTaxasEstouradas: ${error.message}`);
  return data || [];
}

// ─── ENTREGA AUTOMÁTICA (distância de carro) ──────────────────────────────────
// A conta e as chamadas ao mapa moram em services/entrega.js. Aqui fica o que
// depende do banco: a regra (ajustável no info_restaurante sem publicar), o
// ponto da loja e a gravação no rascunho.

const entrega = require('./entrega');

const MOTIVO_MANUAL = {
  nao_encontrado: 'o mapa não achou o endereço',
  impreciso: 'o mapa achou só a rua, não a casa',
  fora_da_cidade: 'endereço fora de Umuarama',
  longe: 'mais longe que o limite',
  rota_estranha: 'rota do mapa não bateu, conferir',
  sem_numero: 'endereço sem número',
  sem_loja: 'ponto da loja não configurado',
  erro: 'mapa fora do ar',
};

// Chaves do info_restaurante que mexem na regra. Ausente = valor de fábrica.
const CHAVES_REGRA = {
  entrega_auto: 'ligado',
  entrega_base: 'base',
  entrega_km_base: 'kmBase',
  entrega_por_km: 'porKm',
  entrega_km_cobranca: 'cobrancaKm',
  entrega_retorno_fracao: 'retornoFracao',
  entrega_retorno_pagamentos: 'retornoPagamentos',
  entrega_chuva: 'chuva',
  entrega_chuva_extra: 'chuvaExtra',
  entrega_km_max: 'kmMax',
  loja_lat: 'lojaLat',
  loja_lng: 'lojaLng',
};

let cacheRegra = { valor: null, ts: 0 };
async function lerRegraEntrega() {
  if (cacheRegra.valor && Date.now() - cacheRegra.ts < 60_000) return cacheRegra.valor;
  const { data, error } = await sb.from('info_restaurante').select('chave, valor').in('chave', Object.keys(CHAVES_REGRA));
  if (error) throw new Error(`Supabase/lerRegraEntrega: ${error.message}`);

  const lido = {};
  for (const { chave, valor } of data || []) lido[CHAVES_REGRA[chave]] = valor;
  const num = (v, padrao) => {
    const n = Number(String(v ?? '').replace(',', '.'));
    return v != null && v !== '' && Number.isFinite(n) && n >= 0 ? n : padrao;
  };
  const P = entrega.REGRA_PADRAO;
  const regra = {
    ligado: String(lido.ligado ?? 'true').toLowerCase() !== 'false',
    base: num(lido.base, P.base),
    kmBase: num(lido.kmBase, P.kmBase),
    porKm: num(lido.porKm, P.porKm),
    cobrancaKm: lido.cobrancaKm === 'km_cheio' ? 'km_cheio' : P.cobrancaKm,
    retornoFracao: num(lido.retornoFracao, P.retornoFracao),
    retornoPagamentos: lido.retornoPagamentos != null
      ? String(lido.retornoPagamentos).toLowerCase().split(/[,;\s]+/).filter(Boolean)
      : [...P.retornoPagamentos],
    chuva: ['sim', 'nao', 'auto'].includes(String(lido.chuva).toLowerCase()) ? String(lido.chuva).toLowerCase() : P.chuva,
    chuvaExtra: num(lido.chuvaExtra, P.chuvaExtra),
    kmMax: num(lido.kmMax, P.kmMax),
    loja: lido.lojaLat != null && lido.lojaLng != null && Number.isFinite(Number(lido.lojaLat)) && Number.isFinite(Number(lido.lojaLng))
      ? { lat: Number(lido.lojaLat), lng: Number(lido.lojaLng) }
      : null,
  };
  cacheRegra = { valor: regra, ts: Date.now() };
  return regra;
}

// O ponto da loja é achado uma vez pelo endereço e guardado no banco — dá pra
// corrigir à mão em loja_lat/loja_lng se o mapa errar a porta.
async function pontoDaLoja(regra, chave) {
  if (regra.loja) return regra.loja;
  const g = await entrega.geocodificar(entrega.LOJA_ENDERECO, { chave });
  if (!g.ok) return null;
  const loja = { lat: g.lat, lng: g.lng };
  await sb.from('info_restaurante').upsert([
    { chave: 'loja_lat', valor: String(loja.lat) },
    { chave: 'loja_lng', valor: String(loja.lng) },
  ], { onConflict: 'chave' });
  cacheRegra = { valor: null, ts: 0 };
  return loja;
}

async function calcularEntregaAutomatica(rascunho) {
  try {
    const chave = process.env.GOOGLE_MAPS_API_KEY;
    if (!chave) return { ok: false, motivo: 'desligado' };
    const regra = await lerRegraEntrega();
    if (!regra.ligado) return { ok: false, motivo: 'desligado' };
    const loja = await pontoDaLoja(regra, chave);
    return await entrega.calcularEntrega({
      endereco: rascunho.endereco,
      formaPagamento: rascunho.forma_pagamento,
      regra, loja, chave,
    });
  } catch (err) {
    return { ok: false, motivo: 'erro', erro: err.message };
  }
}

// Grava a taxa já como AVISADA: quem conta o valor pro cliente é a própria
// conversa (salvar_dados_pedido devolve o número e o resumo na mesma hora).
// Se o poller também avisasse, o cliente receberia o total duas vezes.
async function gravarTaxaAutomatica(telefone, auto) {
  const agora = new Date().toISOString();
  const { data, error } = await sb
    .from('pedido_rascunho')
    .update({
      taxa_entrega: money(auto.taxa),
      taxa_status: 'automatica',
      taxa_solicitada_em: agora,
      taxa_avisada_em: agora,
    })
    .eq('telefone', telefone)
    .is('taxa_entrega', null)
    .select('telefone');
  if (error) throw new Error(`Supabase/gravarTaxaAutomatica: ${error.message}`);

  // Registro pra conferir depois se o valor bateu com o do entregador. Vai
  // direto pro agent_logs porque o logger só guarda aviso e erro.
  sb.from('agent_logs').insert({
    nivel: 'info',
    etapa: 'taxa/automatica',
    telefone,
    mensagem: `Entrega ${auto.km} km = R$ ${auto.taxa}`,
    dados: {
      km: auto.km, corrida: auto.corrida, retorno: auto.retorno, chuva: auto.chuva,
      total: auto.taxa, endereco_mapa: auto.formatado, ponto: auto.origemPonto,
    },
  }).then(() => {}, () => {});

  return (data || []).length > 0;
}

// Mudou o endereço ou a forma de pagamento depois de a taxa automática sair:
// o valor velho não vale mais (outro km, ou o retorno entrou/saiu). Só a
// automática é zerada — refazer custa um segundo. A digitada pela equipe
// continua como sempre foi: zerar faria a cozinha calcular de novo só porque
// o cliente reescreveu o endereço com uma vírgula a mais.
const chaveEndereco = (t) => normalizar(t).replace(/[^a-z0-9]/g, '');
function camposQueZeramTaxa(atual, campos) {
  if (atual?.taxa_status !== 'automatica') return null;
  const mudouEndereco = campos.endereco !== undefined && chaveEndereco(campos.endereco) !== chaveEndereco(atual.endereco);
  const mudouPagamento = campos.forma_pagamento !== undefined && campos.forma_pagamento !== atual.forma_pagamento;
  if (!mudouEndereco && !mudouPagamento) return null;
  return { taxa_entrega: null, taxa_status: null, taxa_solicitada_em: null, taxa_avisada_em: null };
}

// Valor de segurança, ajustável pelo painel sem publicar código.
async function buscarTaxaPadrao(fallback) {
  const { data } = await sb
    .from('info_restaurante').select('valor').eq('chave', 'taxa_entrega_padrao').maybeSingle();
  const n = Number(String(data?.valor || '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// ─── CHAVE MESTRA: LOJA ABERTA / FECHADA ──────────────────────────────────────
// O botão "Aberta/Fechada" do painel é quem manda. O agente lê essa chave a
// cada mensagem, então um clique na cozinha tem efeito imediato — inclusive
// para testar fora do horário.
//
// Cache curto: sem ele seria uma consulta por mensagem recebida. 15s é rápido
// o bastante pra ninguém perceber o clique demorando, e evita martelar o banco
// numa rajada de mensagens.
const CACHE_LOJA_MS = 15_000;
let cacheLoja = { valor: null, ts: 0 };

async function buscarLojaAberta() {
  if (cacheLoja.valor !== null && Date.now() - cacheLoja.ts < CACHE_LOJA_MS) {
    return cacheLoja.valor;
  }
  const { data, error } = await sb
    .from('info_restaurante')
    .select('valor')
    .eq('chave', 'loja_aberta')
    .maybeSingle();

  if (error) throw new Error(`Supabase/buscarLojaAberta: ${error.message}`);

  // Chave ausente conta como ABERTA: melhor atender de mais do que ficar mudo
  // por causa de uma linha que alguém apagou sem querer.
  const aberta = data?.valor == null ? true : String(data.valor) !== 'false';
  cacheLoja = { valor: aberta, ts: Date.now() };
  return aberta;
}

async function definirLojaAberta(aberta) {
  const { error } = await sb
    .from('info_restaurante')
    .upsert({ chave: 'loja_aberta', valor: aberta ? 'true' : 'false' }, { onConflict: 'chave' });
  if (error) throw new Error(`Supabase/definirLojaAberta: ${error.message}`);
  cacheLoja = { valor: aberta, ts: Date.now() };
}

// Marcadores de "já fiz a abertura/fechamento automático de hoje". Guardados
// no banco (e não em memória) porque o container reinicia a cada deploy e a
// automação não pode rodar duas vezes no mesmo dia — senão reabriria uma loja
// que a cozinha fechou de propósito.
async function lerMarcador(chave) {
  const { data } = await sb.from('info_restaurante').select('valor').eq('chave', chave).maybeSingle();
  return data?.valor || null;
}

async function gravarMarcador(chave, valor) {
  const { error } = await sb
    .from('info_restaurante')
    .upsert({ chave, valor }, { onConflict: 'chave' });
  if (error) throw new Error(`Supabase/gravarMarcador(${chave}): ${error.message}`);
}

async function buscarInfo() {
  const { data, error } = await sb.from('info_restaurante').select('chave, valor');
  if (error) throw new Error(`Supabase/buscarInfo: ${error.message}`);
  const info = {};
  for (const row of (data || [])) info[row.chave] = row.valor;
  return info;
}

// ─── CLIENTES ─────────────────────────────────────────────────────────────────

// Upsert leve chamado na PRIMEIRA MENSAGEM de qualquer conversa (não só na
// compra). Nunca sobrescreve nome/origem de um contato que já existe —
// preserva a atribuição do primeiro contato. Não lança: chamado é best-effort.
async function garantirCliente(telefone, pushName, adInfo) {
  const tel = String(telefone).replace(/\D/g, '');
  const payload = { telefone: tel, nome: pushName || 'Cliente', total_pedidos: 0, total_gasto: 0 };
  if (adInfo) {
    payload.veio_de_anuncio = true;
    payload.anuncio_meta = adInfo;
  }
  const { error } = await sb
    .from('clientes')
    .upsert(payload, { onConflict: 'telefone', ignoreDuplicates: true });
  if (error) throw new Error(`Supabase/garantirCliente: ${error.message}`);

  if (adInfo) await garantirBrindeDeAnuncio(tel);
}

// ─── BRINDE DE QUEM VEIO DE ANÚNCIO ───────────────────────────────────────────
// Quem chega por anúncio tem direito a um refrigerante mini de 200ml, qualquer
// sabor. No catálogo isso é UM produto só ("Refrigerante 200ml Pet") — o sabor
// é escolhido na hora de montar, então não existe lista de sabores a validar.
//
// Vira um cupom de brinde normal em vez de uma regra à parte: assim ele passa
// pelas mesmas travas que já existem (o item tem que estar em itens_permitidos,
// o preço é zerado pelo código, e a baixa é dada no pedido). A LLM continua sem
// conseguir dar comida de graça por conta própria.
//
// O código do cupom carrega o telefone e a coluna é UNIQUE: o insert é
// idempotente por construção. Cliente que voltar por outro anúncio não ganha
// um segundo brinde — é bônus de aquisição, uma vez por pessoa.
const BRINDE_ANUNCIO = 'Refrigerante 200ml Pet';
const VALIDADE_BRINDE_ANUNCIO_DIAS = 7;

async function garantirBrindeDeAnuncio(telefone) {
  const tel = String(telefone).replace(/\D/g, '');

  const { data: cliente } = await sb.from('clientes').select('id').eq('telefone', tel).maybeSingle();
  if (!cliente) return false;

  const validoAte = new Date(Date.now() + VALIDADE_BRINDE_ANUNCIO_DIAS * 86_400_000)
    .toISOString().slice(0, 10);

  const { error } = await sb.from('cupons').upsert({
    cliente_id:          cliente.id,
    codigo:              `ANUNCIO-${tel}`,
    tipo:                'brinde',
    descricao:           '1 refrigerante mini de 200ml (qualquer sabor) — cortesia de quem veio pelo anúncio',
    itens_permitidos:    [BRINDE_ANUNCIO],
    desconto_percentual: 0,
    valido_ate:          validoAte,
    usado:               false,
  }, { onConflict: 'codigo', ignoreDuplicates: true });

  if (error) throw new Error(`Supabase/garantirBrindeDeAnuncio: ${error.message}`);
  return true;
}

// Marca o primeiro sinal real de interesse (carrinho montado) — idempotente,
// nunca sobrescreve um timestamp já setado. Alimenta a tag gerada em clientes.
async function marcarInteresse(telefone) {
  const tel = String(telefone).replace(/\D/g, '');
  const { error } = await sb
    .from('clientes')
    .update({ demonstrou_interesse_em: new Date().toISOString() })
    .eq('telefone', tel)
    .is('demonstrou_interesse_em', null);
  if (error) throw new Error(`Supabase/marcarInteresse: ${error.message}`);
}

async function buscarOuCriarCliente(nome, telefone, endereco) {
  const tel = String(telefone).replace(/\D/g, '');

  const { data: ex } = await sb
    .from('clientes')
    .select('id, total_pedidos, total_gasto, primeiro_pedido, veio_de_anuncio')
    .eq('telefone', tel)
    .maybeSingle();

  if (ex) {
    // Atualiza nome/endereço se vieram (cliente pode ter mudado)
    const patch = {};
    if (nome) patch.nome = nome;
    if (endereco) patch.endereco = endereco;
    if (Object.keys(patch).length) await sb.from('clientes').update(patch).eq('id', ex.id);
    return ex;
  }

  const { data, error } = await sb
    .from('clientes')
    .insert({ nome, telefone: tel, endereco: endereco || null, total_pedidos: 0, total_gasto: 0 })
    .select('id, total_pedidos, total_gasto, primeiro_pedido, veio_de_anuncio')
    .single();
  if (error) throw new Error(`Supabase/criarCliente: ${error.message}`);
  return data;
}

async function atualizarStatsCliente(cliente, totalPedido) {
  const agora = new Date().toISOString();
  const patch = {
    total_pedidos: (cliente.total_pedidos || 0) + 1,
    total_gasto: parseFloat(((cliente.total_gasto || 0) + totalPedido).toFixed(2)),
    ultimo_pedido: agora,
    data_ultima_interacao: agora,
  };
  if (!cliente.primeiro_pedido) patch.primeiro_pedido = agora;

  const { error } = await sb.from('clientes').update(patch).eq('id', cliente.id);
  if (error) throw new Error(`Supabase/atualizarStats: ${error.message}`);
}

// ─── CUPONS / OFERTAS DE RECOMPRA ─────────────────────────────────────────────
// O agente de recompra (projeto separado) manda ofertas com cupom pelo
// WhatsApp e grava em `cupons` + `ofertas_enviadas`. Este agente de
// atendimento só LÊ essas tabelas pra saber se o cliente que está falando
// agora tem uma oferta ativa — nunca cria oferta, só consome.

// Retorna o cupom ativo (não usado, dentro da validade) mais recente do
// cliente, ou null se não houver nenhum. Isso é o que dá ao agente de
// atendimento o "contexto" de que uma oferta foi enviada.
async function buscarCupomAtivoPorTelefone(telefone) {
  const tel = String(telefone).replace(/\D/g, '');

  const { data: cliente } = await sb.from('clientes').select('id').eq('telefone', tel).maybeSingle();
  if (!cliente) return null;

  const hoje = hojeLocal();
  const { data: cupom, error } = await sb
    .from('cupons')
    .select('id, codigo, desconto_percentual, valido_ate, usado, cliente_id, tipo, descricao, itens_permitidos')
    .eq('cliente_id', cliente.id)
    .eq('usado', false)
    .gte('valido_ate', hoje)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Supabase/buscarCupomAtivo: ${error.message}`);

  return cupom || null;
}

// Dá baixa no cupom (nunca mais reutilizável) e marca a oferta como
// convertida. Best-effort: chamado DEPOIS que o pedido já foi criado com
// sucesso — se isso falhar, o pedido continua válido, só loga o problema
// (mesmo padrão de atualizarStatsCliente abaixo).
async function darBaixaCupom(cupomId, pedidoId) {
  const { error: errCupom } = await sb
    .from('cupons')
    .update({ usado: true, pedido_id: pedidoId })
    .eq('id', cupomId)
    .eq('usado', false); // condição evita dar baixa duas vezes numa corrida
  if (errCupom) throw new Error(`Supabase/darBaixaCupom: ${errCupom.message}`);

  const { error: errOferta } = await sb
    .from('ofertas_enviadas')
    .update({ converteu: true, pedido_convertido_id: pedidoId })
    .eq('cupom_id', cupomId);
  if (errOferta) throw new Error(`Supabase/marcarOfertaConvertida: ${errOferta.message}`);
}

// ─── PRECIFICAÇÃO (fonte única) ───────────────────────────────────────────────
// Chamada em DOIS momentos: quando o agente monta o resumo "Confira seu pedido"
// e quando o SISTEMA cria o pedido após o SIM. Como os dois passam por aqui,
// é impossível o resumo mostrar um total e o pedido gravar outro — que era
// exatamente o bug da taxa de entrega (R$ 5 no resumo, R$ 10 no confirmado).
//
// Repreça sempre a partir do catálogo FRESCO por produto_id: não confia no
// preço cacheado no rascunho, que pode ter envelhecido durante a conversa.

// Confere se os itens do pedido são EXATAMENTE a composição do combo. Sem esta
// checagem bastaria a LLM marcar "combo" num pedido qualquer pra 3 marmitas
// grandes saírem pelo preço de uma — é a mesma classe de furo do brinde, onde
// item escolhido por texto livre virava comida de graça.
function conferirComposicaoDoCombo(combo, itensValidados) {
  const esperado = new Map();
  for (const i of combo.itens) {
    esperado.set(i.produto_id, (esperado.get(i.produto_id) || 0) + i.quantidade);
  }
  const recebido = new Map();
  for (const i of itensValidados) {
    recebido.set(i.produto_id, (recebido.get(i.produto_id) || 0) + Number(i.quantidade || 0));
  }

  if (esperado.size !== recebido.size) return false;
  for (const [produtoId, qtd] of esperado) {
    if (recebido.get(produtoId) !== qtd) return false;
  }
  return true;
}

async function precificarPedido({ itens, itensBrinde, tipoEntrega, cupom, taxaEntrega, combo }) {
  const listaItens = parseItens(itens);
  if (!listaItens.length) throw new Error('Pedido sem itens válidos.');

  // Brinde só existe se houver cupom de brinde ativo. Sem essa trava, bastaria
  // a LLM preencher itens_brinde por conta própria pra dar comida de graça.
  const cupomEhBrinde = cupom?.tipo === 'brinde';
  let listaBrinde = cupomEhBrinde ? parseItens(itensBrinde) : [];

  // E o brinde tem que estar na lista do cupom. A busca por nome do catálogo é
  // aproximada — "refrigerante" casa com a Coca de 2L —, então sem conferir
  // aqui o cliente poderia levar 2 litros no lugar do mini de 200ml.
  const permitidos = cupom?.itens_permitidos;
  if (cupomEhBrinde && Array.isArray(permitidos) && permitidos.length) {
    const alvos = permitidos.map(normalizar);
    const recusados = listaBrinde.filter(b => !alvos.includes(normalizar(b.nome)));
    if (recusados.length) {
      logger.warn('pedido/brinde-fora-da-lista', 'Item de cortesia recusado', {
        cupom: cupom.codigo,
        recusados: recusados.map(r => r.nome),
        permitidos,
      });
    }
    listaBrinde = listaBrinde.filter(b => alvos.includes(normalizar(b.nome)));
  }

  const catalogo = await buscarProdutos();
  const listaRepreçada = listaItens.map(i => {
    const prod = catalogo.find(p => p.id === i.produto_id);
    if (!prod) throw new Error(`Produto "${i.nome}" não está mais disponível no cardápio.`);
    return { ...i, preco_unitario: precoFinal(prod) };
  });

  // Combo só vale se a composição bater. Não bateu, cai pro preço avulso: o
  // cliente paga a soma real do que pediu, em vez de um preço de combo que
  // não corresponde ao que vai sair da cozinha.
  let comboAplicado = combo || null;
  if (comboAplicado && !conferirComposicaoDoCombo(comboAplicado, listaRepreçada)) {
    logger.warn('pedido/combo-composicao-divergente', 'Combo ignorado: itens não batem com a composição', {
      combo: comboAplicado.slug,
      esperado: comboAplicado.itens.map(i => `${i.quantidade}x ${i.nome}`),
      recebido: listaRepreçada.map(i => `${i.quantidade}x ${i.nome}`),
    });
    comboAplicado = null;
  }

  const totais = calcularTotais({ itens: listaRepreçada, tipoEntrega, cupom, taxaEntrega, combo: comboAplicado });
  return { itens: listaRepreçada, brindes: listaBrinde, combo: comboAplicado, ...totais };
}

// ─── PEDIDOS ──────────────────────────────────────────────────────────────────

async function criarPedidoCompleto({ nomeCliente, telefone, tipoEntrega, endereco, formaPagamento, trocoPara, taxaEntrega, itens, cupom, itensBrinde, observacaoGeral, combo }) {
  const tel = String(telefone).replace(/\D/g, '');

  // `taxaCobrada` (e não taxaEntrega) porque o parâmetro de entrada já usa esse
  // nome: aqui é o valor que a precificação de fato aplicou.
  const {
    itens: listaRepreçada, brindes: listaBrinde,
    subtotal, taxaEntrega: taxaCobrada, desconto, total,
    combo: comboAplicado,
  } = await precificarPedido({ itens, itensBrinde, tipoEntrega, cupom, taxaEntrega, combo });

  const cliente = await buscarOuCriarCliente(nomeCliente, tel, endereco);
  // Canal de origem do pedido, pra medir depois de onde vem cada venda.
  // Cupom só existe vindo do agente de recompra — é o sinal mais forte de
  // origem, sobrepõe até anúncio (o cliente pode ter vindo de anúncio há
  // meses e estar comprando agora por causa de uma oferta de recompra).
  const canal = cupom ? 'recompra' : (cliente.veio_de_anuncio ? 'whatsapp_anuncio' : 'whatsapp_organico');

  // Troco só existe em dinheiro. Zero significa "cliente tem o valor certo" —
  // é informação útil pro entregador, então é gravado como 0 e não como nulo.
  const troco = (formaPagamento === 'dinheiro' && trocoPara != null)
    ? money(trocoPara)
    : null;

  const { data: pedido, error: pErr } = await sb
    .from('pedidos')
    .insert({
      cliente_id: cliente.id,
      status: 'pendente',
      tipo_entrega: tipoEntrega,
      endereco_entrega: endereco || null,
      forma_pagamento: formaPagamento,
      troco_para: troco,
      subtotal,
      taxa_entrega: taxaCobrada,
      combo_id: comboAplicado ? comboAplicado.id : null,
      desconto,
      cupom_id: cupom ? cupom.id : null,
      total,
      observacao: observacaoGeral ? String(observacaoGeral).trim() : null,
      canal,
    })
    .select('id, numero_pedido, total')
    .single();
  if (pErr) throw new Error(`Supabase/criarPedido: ${pErr.message}`);

  const rows = listaRepreçada.map(i => ({
    pedido_id: pedido.id,
    produto_id: i.produto_id || null,
    nome_produto: i.nome,
    quantidade: Number(i.quantidade),
    preco_unitario: Number(i.preco_unitario),
    observacao: i.observacao || null,
    total: money(Number(i.preco_unitario) * Number(i.quantidade)),
  }));

  // Itens de cortesia entram no pedido zerados, pra cozinha ver que tem que
  // incluir e o ERP conseguir medir quanto a campanha custou em brinde.
  for (const b of listaBrinde) {
    rows.push({
      pedido_id: pedido.id,
      produto_id: b.produto_id || null,
      nome_produto: `${b.nome} (brinde)`,
      quantidade: Number(b.quantidade) || 1,
      preco_unitario: 0,
      total: 0,
    });
  }

  const { error: iErr } = await sb.from('itens_pedido').insert(rows);
  if (iErr) {
    // Compensa: sem isto, um pedido "cabeçalho" sem nenhum item ficava
    // órfão no banco (aparecia no ERP com total mas 0 itens), e a nova
    // tentativa do cliente criaria outro pedido do zero por cima.
    await sb.from('pedidos').delete().eq('id', pedido.id).then(() => {}, () => {});
    throw new Error(`Supabase/criarItens: ${iErr.message}`);
  }

  try {
    await atualizarStatsCliente(cliente, total);
  } catch (e) {
    // Pedido e itens já estão gravados e são válidos — uma falha só nas
    // estatísticas do cliente não pode fazer o fluxo cair no catch de
    // "pedido falhou" e o cliente tentar de novo (o que criaria um
    // pedido de verdade duplicado). Só loga.
    logger.warn('pedido/stats-cliente-falhou', e.message, { clienteId: cliente.id, numeroPedido: pedido.numero_pedido });
  }

  if (cupom) {
    try {
      await darBaixaCupom(cupom.id, pedido.id);
    } catch (e) {
      // Mesmo raciocínio: o pedido já é válido e não deve ser desfeito por
      // uma falha na baixa do cupom. Só loga — mas isso merece alerta,
      // porque um cupom não baixado pode ser reaproveitado depois.
      logger.error('pedido/baixa-cupom-falhou', e.message, { cupomId: cupom.id, numeroPedido: pedido.numero_pedido });
    }
  }

  return {
    numeroPedido: pedido.numero_pedido,
    total, subtotal, taxaEntrega: taxaCobrada, desconto,
    trocoPara: troco,
    cupomAplicado: cupom ? cupom.codigo : null,
    brindes: listaBrinde.map(b => `${b.quantidade || 1}x ${b.nome}`),
    formaPagamento,
  };
}

// Último pedido ainda pendente do cliente. Usado para conferir o VALOR do
// comprovante PIX contra o total real antes de liberar pra cozinha.
async function buscarPedidoPendente(telefone) {
  const tel = String(telefone).replace(/\D/g, '');

  const { data: cli } = await sb.from('clientes').select('id').eq('telefone', tel).maybeSingle();
  if (!cli?.id) throw new Error('Cliente não encontrado.');

  const { data: pedidos, error } = await sb
    .from('pedidos')
    .select('id, numero_pedido, total')
    .eq('cliente_id', cli.id)
    .eq('status', 'pendente')
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(`Supabase/buscarPedidoPendente: ${error.message}`);
  if (!pedidos?.length) throw new Error('Nenhum pedido pendente encontrado para este cliente.');

  return pedidos[0];
}

// Pedidos de HOJE do cliente, do mais novo pro mais antigo. Alimentam o
// pós-venda ("já saiu?", "deu certo?") — sem isso o agente não sabia que o
// pedido existia e ou chamava atendente, ou reenviava o resumo do carrinho.
function variantesTelefone(telefone) {
  const tel = String(telefone).replace(/\D/g, '');
  const m = tel.match(/^55(\d{2})9?(\d{8})$/);
  return m ? [`55${m[1]}${m[2]}`, `55${m[1]}9${m[2]}`] : [tel];
}

async function pedidosDeHoje(telefone) {
  const { data: clis } = await sb.from('clientes').select('id').in('telefone', variantesTelefone(telefone));
  if (!clis?.length) return [];
  const { data, error } = await sb
    .from('pedidos')
    .select('numero_pedido, status, tipo_entrega, total, created_at')
    .in('cliente_id', clis.map(c => c.id))
    .gte('created_at', `${hojeLocal()}T00:00:00-03:00`)
    .neq('status', 'cancelado')
    .order('created_at', { ascending: false })
    .limit(5);
  if (error) throw new Error(`Supabase/pedidosDeHoje: ${error.message}`);
  return data || [];
}

// Nome pra comanda sem perguntar: o do último pedido, ou o do WhatsApp quando
// ele parece um nome de gente. "Me passa seu nome completo?" era a pergunta a
// mais em quase todo pedido, e às vezes repetida ("confirma seu nome completo").
const NOMES_INVALIDOS = new Set(['cliente', 'voce', 'você', 'eu']);
function nomeUtil(nome) {
  const limpo = String(nome || '').replace(/[^\p{L}\p{M}\s'.-]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (limpo.replace(/[^\p{L}]/gu, '').length < 2) return null;
  if (NOMES_INVALIDOS.has(limpo.toLowerCase())) return null;
  return limpo.slice(0, 60);
}
async function nomeConhecido(telefone, pushName) {
  const tel = String(telefone).replace(/\D/g, '');
  const { data: cli } = await sb.from('clientes').select('nome, total_pedidos').eq('telefone', tel).maybeSingle();
  if (cli?.total_pedidos > 0 && nomeUtil(cli.nome)) return nomeUtil(cli.nome);
  return nomeUtil(pushName);
}

async function atualizarStatusPedido(telefone, novoStatus) {
  const pedido = await buscarPedidoPendente(telefone);

  const { error: uErr } = await sb.from('pedidos').update({ status: novoStatus }).eq('id', pedido.id);
  if (uErr) throw new Error(`Supabase/atualizarStatus: ${uErr.message}`);

  return pedido;
}

// ─── PIX DO CARDÁPIO ONLINE (14/12) ───────────────────────────────────────────
// Pedido feito no cardápio com PIX fica em 'aguardando_pix' até alguém
// conferir o pagamento. O comprovante chega de dois jeitos: anexado no próprio
// cardápio, ou mandado aqui no WhatsApp. Nos dois, o agente lê a imagem e o
// BANCO decide (agente_conferir_pix_cardapio): valor igual ao total → vai pra
// cozinha e imprime; qualquer outra coisa → fica pra equipe conferir no painel.
const BUCKET_COMPROVANTES = 'comprovantes';

async function buscarPixCardapioPendente(telefone) {
  const { data, error } = await sb.rpc('agente_pix_cardapio_pendente', { p_tel: String(telefone).replace(/\D/g, '') });
  if (error) throw new Error(`Supabase/buscarPixCardapioPendente: ${error.message}`);
  return (Array.isArray(data) ? data[0] : data) || null;
}

async function comprovantesDoCardapioParaConferir() {
  const { data, error } = await sb.rpc('agente_comprovantes_para_conferir');
  if (error) throw new Error(`Supabase/comprovantesParaConferir: ${error.message}`);
  return data || [];
}

// valor null = a leitura não deu um valor confiável (vai pra conferência humana)
async function conferirPixCardapio(pedidoId, valor, path, leitura) {
  const { data, error } = await sb.rpc('agente_conferir_pix_cardapio', {
    p_pedido: pedidoId, p_valor: valor, p_path: path || null, p_leitura: leitura || {},
  });
  if (error) throw new Error(`Supabase/conferirPixCardapio: ${error.message}`);
  return data;
}

// Guarda o comprovante que veio pelo WhatsApp junto do pedido, pra equipe ver
// a imagem no painel igual quando o cliente anexa pelo cardápio. A pasta é o
// token do pedido — o mesmo padrão que o cardápio usa.
async function guardarComprovanteDoWhatsapp(token, base64, mimetype = 'image/jpeg') {
  const tipo = String(mimetype || 'image/jpeg').split(';')[0];
  const ext = tipo.includes('png') ? 'png' : tipo.includes('webp') ? 'webp' : 'jpg';
  const path = `${token}/whatsapp-${Date.now()}.${ext}`;
  const { error } = await sb.storage.from(BUCKET_COMPROVANTES)
    .upload(path, Buffer.from(base64, 'base64'), { contentType: tipo, upsert: false });
  if (error) throw new Error(`Supabase/guardarComprovante: ${error.message}`);
  return path;
}

async function baixarComprovante(path) {
  const { data, error } = await sb.storage.from(BUCKET_COMPROVANTES).download(path);
  if (error) throw new Error(`Supabase/baixarComprovante: ${error.message}`);
  const buf = Buffer.from(await data.arrayBuffer());
  return { base64: buf.toString('base64'), mimetype: data.type || '' };
}

module.exports = {
  carregarHistorico, salvarMensagem,
  carregarRascunho, salvarRascunho, stamparRascunho, atualizarRascunho, limparRascunho,
  tentarIniciarConfirmacao, tentarIniciarPagamento,
  buscarProdutos, precoFinal, validarItens, buscarItensDoDia, buscarInfo,
  buscarCombos, buscarComboPorId, freteCliente,
  buscarVideoBuffet, precificarPedido,
  solicitarTaxaEntrega, garantirPedidoDeTaxa, definirTaxaEntrega, reivindicarAvisosDeTaxa,
  calcularEntregaAutomatica, lerRegraEntrega, camposQueZeramTaxa,
  buscarTaxasEstouradas, buscarTaxaPadrao,
  buscarLojaAberta, definirLojaAberta, lerMarcador, gravarMarcador,
  garantirCliente, garantirBrindeDeAnuncio, marcarInteresse, buscarOuCriarCliente, criarPedidoCompleto,
  atualizarStatusPedido, buscarPedidoPendente,
  pedidosDeHoje, nomeConhecido, nomeUtil,
  buscarCupomAtivoPorTelefone, darBaixaCupom,
  verificarPausa, pausarAtendimento, retomarAtendimento, reivindicarFollowups, reivindicarTravados,
  criarAlertaAtendimento,
  buscarPixCardapioPendente, comprovantesDoCardapioParaConferir, conferirPixCardapio,
  guardarComprovanteDoWhatsapp, baixarComprovante,
};
