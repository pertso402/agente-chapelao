'use strict';

// PIX de pedido feito no CARDÁPIO ONLINE: o comprovante chega pelo WhatsApp ou
// anexado no cardápio, e o agente confere. Aqui o banco, a visão e o WhatsApp
// são falsos — o que se testa é a decisão: liberar, chamar a equipe ou deixar
// pro fluxo normal.
//
//   npm run test:pix-cardapio

process.env.SUPA_URL = 'https://falso.supabase.co';
process.env.SUPA_SERVICE_KEY = 'falso';
process.env.OPENAI_API_KEY = 'sk-falso';
process.env.EVOLUTION_URL = 'https://falso';
delete process.env.CENTRAL_FULL_AGENT;

const assert = require('assert');

// ─── falsos ─────────────────────────────────────────────────────────────────
const db = { respostas: {}, chamadas: [] };
function falso(caminho, alvo) {
  const id = require.resolve(caminho);
  require.cache[id] = { id, filename: id, loaded: true, exports: alvo };
}
falso('../src/services/supabase.js', new Proxy({}, {
  get(_a, nome) {
    if (nome === 'then') return undefined;
    return async (...args) => {
      db.chamadas.push({ nome: String(nome), args });
      const r = db.respostas[nome];
      return typeof r === 'function' ? r(...args) : (r ?? null);
    };
  },
}));
const enviados = [];
falso('../src/services/evolution.js', new Proxy({}, {
  get(_a, nome) {
    if (nome === 'then') return undefined;
    if (nome === 'enviarTexto') return async (tel, texto) => { enviados.push({ tel, texto }); return {}; };
    if (nome === 'manterDigitando') return () => () => {};
    return async () => null;
  },
}));
const visao = { resposta: null, chamadas: 0 };
falso('../src/services/media.js', {
  transcreverAudio: async () => '',
  analisarImagem: async () => { visao.chamadas++; return visao.resposta; },
});

const app = require('../src/index.js');
const { linkCardapio, saudacaoCardapio } = require('../src/cardapio.js');
const { conferirComprovanteDoCardapio } = app._testes;

const chamou = (nome) => db.chamadas.filter((c) => c.nome === nome);
const leitura = (valor, ok = true) => ({
  isComprovante: ok, comprovanteDuvidoso: !ok, valor, confianca: ok ? 'alta' : 'baixa',
  analise: 'comprovante pix', dados: { eh_comprovante: true },
});
const PEDIDO = { id: 'ped-1', numero: 512, total: 34.2, token: 'tok-1', comprovante_path: null };

let passou = 0;
async function teste(nome, fn) {
  db.respostas = {}; db.chamadas.length = 0; enviados.length = 0; visao.chamadas = 0; visao.resposta = null;
  try { await fn(); passou++; console.log(`  ✅ ${nome}`); }
  catch (err) { console.error(`  ❌ ${nome}\n     ${err.message}`); process.exitCode = 1; }
}

(async () => {
  console.log('\n🧾 PIX do cardápio conferido pelo agente\n');

  // ── link ──
  await teste('link do cardápio leva o cupom do cliente e a saudação avisa', () => {
    delete process.env.CARDAPIO_URL;
    assert.strictEqual(linkCardapio({}), 'https://cardapio-chapelao.vercel.app/?src=whatsapp');
    const link = linkCardapio({ cupom: 'ALM-4458' });
    assert.strictEqual(link, 'https://cardapio-chapelao.vercel.app/?src=whatsapp&cupom=ALM-4458');
    const txt = saudacaoCardapio('Ana', link, { codigo: 'ALM-4458', tipo: 'brinde', descricao: '1 sobremesa por nossa conta' });
    assert.match(txt, /cupom \*ALM-4458\* já vai preenchido.*sobremesa/);
    assert.doesNotMatch(saudacaoCardapio('Ana', linkCardapio({})), /cupom/);
  });

  // ── WhatsApp ──
  await teste('WhatsApp: sem pedido do cardápio esperando PIX, segue o fluxo normal', async () => {
    db.respostas.buscarPixCardapioPendente = null;
    const tratou = await conferirComprovanteDoCardapio({ telefone: '5544999990001', r: leitura(34.2), b64: 'AA', mime: 'image/jpeg', requestId: 't' });
    assert.strictEqual(tratou, false);
    assert.strictEqual(chamou('conferirPixCardapio').length, 0);
  });

  await teste('WhatsApp: valor certo guarda o print, libera e avisa o cliente', async () => {
    db.respostas.buscarPixCardapioPendente = PEDIDO;
    db.respostas.guardarComprovanteDoWhatsapp = 'tok-1/whatsapp-1.jpg';
    db.respostas.conferirPixCardapio = { ok: true, numero: 512, total: 34.2 };
    const tratou = await conferirComprovanteDoCardapio({ telefone: '5544999990001', r: leitura(34.2), b64: 'AA', mime: 'image/jpeg', requestId: 't' });
    assert.strictEqual(tratou, true);
    const [c] = chamou('conferirPixCardapio');
    assert.deepStrictEqual(c.args.slice(0, 3), ['ped-1', 34.2, 'tok-1/whatsapp-1.jpg']);
    assert.match(enviados[0]?.texto || '', /#512.*cozinha/s);
    assert.strictEqual(chamou('criarAlertaAtendimento').length, 0);
  });

  await teste('WhatsApp: leitura duvidosa vai SEM valor (nunca libera) e chama a equipe', async () => {
    db.respostas.buscarPixCardapioPendente = PEDIDO;
    db.respostas.conferirPixCardapio = { ok: false, motivo: 'ilegivel', numero: 512, total: 34.2 };
    const tratou = await conferirComprovanteDoCardapio({ telefone: '5544999990001', r: leitura(34.2, false), b64: 'AA', mime: 'image/jpeg', requestId: 't' });
    assert.strictEqual(tratou, true);
    assert.strictEqual(chamou('conferirPixCardapio')[0].args[1], null);
    assert.strictEqual(chamou('criarAlertaAtendimento').length, 1);
    assert.match(enviados[0]?.texto || '', /equipe/);
  });

  await teste('WhatsApp: valor diferente não libera e chama a equipe', async () => {
    db.respostas.buscarPixCardapioPendente = PEDIDO;
    db.respostas.conferirPixCardapio = { ok: false, motivo: 'valor', numero: 512, total: 34.2 };
    await conferirComprovanteDoCardapio({ telefone: '5544999990001', r: leitura(20), b64: 'AA', mime: 'image/jpeg', requestId: 't' });
    assert.match(chamou('criarAlertaAtendimento')[0].args[2], /DIVERGENTE.*#512/);
    assert.match(enviados[0]?.texto || '', /não bateu/);
  });

  await teste('WhatsApp: pedido do chat esperando PIX tem prioridade sobre o do cardápio', async () => {
    db.respostas.buscarPixCardapioPendente = PEDIDO;
    db.respostas.carregarRascunho = { etapa_atual: 'aguardando_pix' };
    const tratou = await conferirComprovanteDoCardapio({ telefone: '5544999990001', r: leitura(34.2), b64: 'AA', mime: 'image/jpeg', requestId: 't' });
    assert.strictEqual(tratou, false);
    assert.strictEqual(chamou('conferirPixCardapio').length, 0);
  });

  // ── anexado no cardápio ──
  const ANEXO = { id: 'ped-2', numero: 513, total: 40, comprovante_path: 'tok-2/1.jpg', telefone: '5544999990002', nome: 'Ana' };

  await teste('anexo: foto com valor certo libera e avisa no WhatsApp', async () => {
    db.respostas.comprovantesDoCardapioParaConferir = [ANEXO];
    db.respostas.baixarComprovante = { base64: 'AA', mimetype: 'image/jpeg' };
    db.respostas.conferirPixCardapio = { ok: true, numero: 513, total: 40 };
    visao.resposta = leitura(40);
    await app.pollarComprovantesCardapio();
    assert.strictEqual(chamou('conferirPixCardapio')[0].args[1], 40);
    assert.strictEqual(enviados[0]?.tel, '5544999990002');
    assert.match(enviados[0].texto, /#513/);
  });

  await teste('anexo: PDF não passa pela visão e vai pra equipe', async () => {
    db.respostas.comprovantesDoCardapioParaConferir = [{ ...ANEXO, comprovante_path: 'tok-2/1.pdf' }];
    db.respostas.baixarComprovante = { base64: 'AA', mimetype: 'application/pdf' };
    db.respostas.conferirPixCardapio = { ok: false, motivo: 'ilegivel', numero: 513, total: 40 };
    await app.pollarComprovantesCardapio();
    assert.strictEqual(visao.chamadas, 0);
    assert.strictEqual(chamou('conferirPixCardapio')[0].args[1], null);
    assert.match(chamou('criarAlertaAtendimento')[0].args[2], /PDF/);
    assert.strictEqual(enviados.length, 0);
  });

  await teste('anexo: já conferido por outro caminho não faz nada', async () => {
    db.respostas.comprovantesDoCardapioParaConferir = [ANEXO];
    db.respostas.baixarComprovante = { base64: 'AA', mimetype: 'image/jpeg' };
    db.respostas.conferirPixCardapio = { ok: false, motivo: 'nao_aguarda' };
    visao.resposta = leitura(40);
    await app.pollarComprovantesCardapio();
    assert.strictEqual(chamou('criarAlertaAtendimento').length, 0);
    assert.strictEqual(enviados.length, 0);
  });

  console.log(`\n${process.exitCode ? '❌ FALHOU' : `✅ ${passou} testes passaram`}\n`);
  process.exit(process.exitCode || 0);
})();
