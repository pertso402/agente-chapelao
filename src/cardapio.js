'use strict';

// Cardápio digital: no primeiro contato do dia o agente cumprimenta e manda o
// link. Se a pessoa seguir pedindo pela conversa, ele anota como sempre.
//
// Pra tirar a saudação com link sem publicar código:
// SAUDACAO_CARDAPIO=false no EasyPanel.

const { hojeLocal } = require('./config');

const cardapioAtivo = () => process.env.SAUDACAO_CARDAPIO !== 'false';
const base = () => process.env.CARDAPIO_URL || 'https://cardapio-chapelao.vercel.app/';

// src=whatsapp faz o pedido entrar no ERP com canal "cardapio_whatsapp";
// utm_medium=anuncio mantém a atribuição de quem veio de anúncio.
// cupom=CODIGO (14/12): o cardápio abre com o cupom da oferta preenchido e o
// banco aplica o desconto/brinde na hora do pedido.
function linkCardapio({ deAnuncio, cupom } = {}) {
  const url = new URL(base());
  url.searchParams.set('src', 'whatsapp');
  if (deAnuncio) url.searchParams.set('utm_medium', 'anuncio');
  if (cupom) url.searchParams.set('cupom', cupom);
  return url.toString();
}

function saudacaoCardapio(pushName, link, oferta = null) {
  const primeiro = String(pushName || '').trim().split(/\s+/)[0];
  const nome = /^\p{L}{2,}$/u.test(primeiro) && primeiro.toLowerCase() !== 'cliente' ? `, ${primeiro}` : '';
  const premio = oferta?.codigo
    ? `\n\n🎁 Seu cupom *${oferta.codigo}* já vai preenchido no link${oferta.tipo === 'brinde' && oferta.descricao ? ` — ${oferta.descricao}` : ''}.`
    : '';
  return `Oi${nome}! 🎩 Aqui é o Chapinha, do Restaurante Chapelão.\n\n` +
    `Os pedidos agora são pelo nosso *cardápio digital*: você vê o buffet de hoje, monta sua marmita, ` +
    `escolhe entrega ou retirada e a forma de pagamento 👇\n${link}${premio}\n\n` +
    `É só fazer seu pedido por esse link. Qualquer dúvida, me chama aqui 😊`;
}

// O link já saiu hoje nesta conversa? (evita repetir a saudação)
function jaMandouLinkHoje(historico) {
  const inicioDoDia = Date.parse(`${hojeLocal()}T00:00:00-03:00`);
  const host = new URL(base()).host;
  return (historico || []).some(h =>
    h.role === 'assistant' && Number(h.ts) >= inicioDoDia && String(h.content).includes(host));
}

// Vai no contexto da LLM depois da saudação. O agente continua com todas as
// ferramentas de pedido.
function notaDoCardapio(link) {
  return `## CARDÁPIO DIGITAL
O cliente já foi cumprimentado hoje e recebeu o link do cardápio digital: ${link}
- Não cumprimente nem se apresente de novo.
- Se ele perguntar como pedir ou pedir o link, mande o link.
- Se ele disser o que quer, preferir pedir por aqui ou não conseguir usar o link, anote o pedido normalmente, com as regras de sempre. Não insista no link e não o repita a cada mensagem.
- Pedido do cardápio no PIX: ele pode anexar o comprovante lá ou mandar aqui. O sistema confere o valor sozinho e avisa quando for pra cozinha — você não precisa fazer nada.`;
}

module.exports = { cardapioAtivo, linkCardapio, saudacaoCardapio, jaMandouLinkHoje, notaDoCardapio };
