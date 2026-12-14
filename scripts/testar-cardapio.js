'use strict';

// Cardápio digital: o agente cumprimenta com o link e, se a pessoa seguir
// pedindo pela conversa, continua anotando. Nada sai da máquina.
//
//   npm run test:cardapio

process.env.SUPA_URL = 'https://falso.supabase.co';
process.env.SUPA_SERVICE_KEY = 'falso';
process.env.OPENAI_API_KEY = 'sk-falso';
delete process.env.SAUDACAO_CARDAPIO;
delete process.env.CARDAPIO_URL;

const assert = require('assert');

let estado;
const zerar = (extra = {}) => {
  estado = { historico: [], rascunho: null, oferta: null, pedidos: [], aberta: true, comprovante: false, enviados: [], rodadas: [], alertas: [], ...extra };
};

const falso = (caminho, exports) => {
  const p = require.resolve(caminho);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

// OpenAI falsa: guarda o que foi pedido ao modelo.
const chamadas = [];
let respostas = [];
falso('openai', class {
  constructor() {
    this.chat = { completions: { create: async (p) => {
      chamadas.push(JSON.parse(JSON.stringify(p)));
      return respostas.shift() || { choices: [{ finish_reason: 'stop', message: { content: 'Pode pedir pelo link 😊' } }] };
    } } };
  }
});

falso('../src/services/supabase.js', new Proxy({}, {
  get(_a, nome) {
    if (nome === 'then') return undefined;
    if (nome === 'precoFinal') return (p) => p.preco;
    return async (...args) => {
      if (nome === 'carregarHistorico') return estado.historico;
      if (nome === 'carregarRascunho') return estado.rascunho;
      if (nome === 'buscarCupomAtivoPorTelefone') return estado.oferta;
      if (nome === 'pedidosDeHoje') return estado.pedidos;
      if (nome === 'buscarLojaAberta') return estado.aberta;
      if (nome === 'verificarPausa') return false;
      if (nome === 'criarAlertaAtendimento') estado.alertas.push(args[2]);
      if (nome === 'buscarProdutos' || nome === 'buscarCombos') return [];
      if (nome === 'buscarItensDoDia') return { carne: ['Frango'], base: ['Arroz'], acompanhamento: [] };
      return null;
    };
  },
}));

const evoReal = require('../src/services/evolution.js');
falso('../src/services/evolution.js', {
  ...evoReal,
  enviarTexto: async (_tel, texto) => { estado.enviados.push(texto); },
  manterDigitando: () => () => {},
});
falso('../src/services/media.js', {
  transcreverAudio: async () => '',
  analisarImagem: async () => ({ isComprovante: estado.comprovante, valor: 31.75, confianca: 'alta', analise: 'comprovante' }),
});

const agente = require('../src/agent.js');
const rodarReal = agente.rodarAgente;
require.cache[require.resolve('../src/agent.js')].exports = {
  ...agente,
  rodarAgente: async (...a) => {
    estado.rodadas.push(a[6]);
    return { texto: 'resposta do agente', atendenteChamado: false, mostrouCardapio: false };
  },
};
const { processarMensagem } = require('../src/index.js');

const mandar = (extra = {}) => processarMensagem({
  telefone: '554499990000', pushName: 'Silvia Souza', tipo: 'text', texto: 'oi', key: { id: 'x' }, ...extra,
}, 'teste');
const imagem = () => mandar({ tipo: 'imageMessage', texto: '', base64: 'dGVzdA==', mimetype: 'image/jpeg' });

let passou = 0;
async function teste(nome, fn) {
  try { await fn(); passou++; console.log(`  ✅ ${nome}`); }
  catch (err) { console.error(`  ❌ ${nome}\n     ${err.message}`); process.exitCode = 1; }
}

(async () => {
  await teste('primeiro "oi" recebe saudação com o link, sem LLM', async () => {
    zerar(); await mandar();
    assert.equal(estado.enviados.length, 1);
    assert.match(estado.enviados[0], /^Oi, Silvia!/);
    assert.ok(estado.enviados[0].includes('https://cardapio-chapelao.vercel.app/?src=whatsapp\n'));
    assert.equal(estado.rodadas.length, 0);
  });
  await teste('quem veio de anúncio leva o link marcado como anúncio', async () => {
    zerar(); await mandar({ adInfo: { titulo: 'x' } });
    assert.ok(estado.enviados[0].includes('utm_medium=anuncio'));
  });
  await teste('depois do link, a conversa segue com o agente', async () => {
    zerar({ historico: [{ role: 'assistant', content: 'https://cardapio-chapelao.vercel.app/?src=whatsapp', ts: Date.now() }] });
    await mandar({ texto: 'tem frango hoje?' });
    assert.deepEqual(estado.enviados, ['resposta do agente']);
    assert.ok(estado.rodadas[0].linkDoCardapio);
  });
  await teste('link de ontem não conta: cumprimenta de novo', async () => {
    zerar({ historico: [{ role: 'assistant', content: 'cardapio-chapelao.vercel.app', ts: Date.now() - 2 * 86_400_000 }] });
    await mandar();
    assert.equal(estado.rodadas.length, 0);
  });
  await teste('quem já pediu hoje não recebe a saudação', async () => {
    zerar({ pedidos: [{ numero_pedido: 7, status: 'pendente', tipo_entrega: 'delivery', total: 30 }] });
    await mandar({ texto: 'quanto falta?' });
    assert.equal(estado.rodadas.length, 1);
    assert.equal(estado.rodadas[0].linkDoCardapio, null);
  });
  await teste('carrinho em andamento termina pelo fluxo antigo', async () => {
    zerar({ rascunho: { itens: [{ nome: 'Marmitex Média', quantidade: 1 }], etapa_atual: 'coletando_dados' } });
    await mandar();
    assert.equal(estado.rodadas[0].linkDoCardapio, null);
  });
  await teste('cliente com cupom recebe o link com o cupom preenchido (o cardápio aplica)', async () => {
    zerar({ oferta: { codigo: 'B1', tipo: 'brinde', descricao: '1 sobremesa por nossa conta' } });
    await mandar();
    assert.equal(estado.rodadas.length, 0);
    assert.ok(estado.enviados[0].includes('cupom=B1'));
    assert.match(estado.enviados[0], /cupom \*B1\*/);
  });
  await teste('comprovante de PIX do cardápio vira alerta pra equipe', async () => {
    zerar({ comprovante: true, pedidos: [{ numero_pedido: 481, status: 'aguardando_pix', tipo_entrega: 'delivery', total: 31.75 }] });
    await imagem();
    assert.equal(estado.rodadas.length, 0);
    assert.match(estado.alertas[0], /PIX CARDÁPIO.*#481/);
    assert.match(estado.enviados[0], /#481/);
  });
  await teste('loja fechada continua só avisando o horário', async () => {
    zerar({ aberta: false }); await mandar({ telefone: '554488880000' });
    assert.ok(!estado.enviados[0].includes('vercel.app'));
  });
  await teste('SAUDACAO_CARDAPIO=false volta ao atendimento anterior', async () => {
    process.env.SAUDACAO_CARDAPIO = 'false';
    zerar(); await mandar();
    delete process.env.SAUDACAO_CARDAPIO;
    assert.equal(estado.rodadas[0].linkDoCardapio, null);
  });
  await teste('depois do link o agente continua podendo anotar pedido', async () => {
    zerar(); chamadas.length = 0;
    const link = 'https://cardapio-chapelao.vercel.app/?src=whatsapp';
    await rodarReal('quero uma média', [], null, 'teste', '554499990000', null, { linkDoCardapio: link });
    assert.ok(chamadas[0].tools.some(x => x.function.name === 'salvar_dados_pedido'));
    assert.ok(chamadas[0].messages[1].content.includes(link));
    assert.ok(chamadas[0].messages[1].content.includes('anote o pedido normalmente'));
  });
  console.log(`\n${process.exitCode ? '❌ FALHOU' : `✅ ${passou} testes passaram`}`);
  process.exit(process.exitCode || 0);
})();
