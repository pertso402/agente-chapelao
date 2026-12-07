'use strict';

// Entrega calculada pela distância (02/12). Sem rede: o mapa, a rota e o
// clima são falsificados, e o que se confere é a CONTA e as recusas — é delas
// que depende o cliente pagar o valor certo ou a equipe ser chamada.
//
//   npm run test:entrega

process.env.SUPA_URL = 'https://falso.supabase.co';
process.env.SUPA_SERVICE_KEY = 'falso';
process.env.OPENAI_API_KEY = 'sk-falso';

const assert = require('assert');
const E = require('../src/services/entrega');

let ok = 0;
async function caso(nome, fn) {
  try { await fn(); ok++; console.log(`  ✓ ${nome}`); }
  catch (err) { console.error(`  ✗ ${nome}\n    ${err.message}`); process.exitCode = 1; }
}

const R = { ...E.REGRA_PADRAO, retornoPagamentos: [...E.REGRA_PADRAO.retornoPagamentos] };
const LOJA = { lat: -23.7650, lng: -53.3200 };

// Ponto ~N km a leste da loja (1 grau de longitude ≈ 101,9 km nesta latitude).
const aLeste = (km) => ({ lat: LOJA.lat, lng: LOJA.lng + km / 101.9 });

function httpFalso({ geo, rotaKm, chuva = { precipitation: 0, weather_code: 0 }, falharRota = false } = {}) {
  const chamadas = [];
  return {
    chamadas,
    async get(url, { params }) {
      chamadas.push(url);
      if (url.includes('geocode')) return { data: geo };
      if (url.includes('open-meteo')) return { data: { current: chuva } };
      throw new Error('url inesperada ' + url);
    },
    async post(url) {
      chamadas.push(url);
      if (falharRota) throw new Error('timeout');
      return { data: { routes: [{ distanceMeters: Math.round(rotaKm * 1000) }] } };
    },
  };
}

function geoOk(ponto, { tipo = 'ROOFTOP', cidade = 'Umuarama', numero = true } = {}) {
  const comps = [
    { long_name: 'Rua Teste', types: ['route'] },
    { long_name: cidade, types: ['administrative_area_level_2', 'political'] },
  ];
  if (numero) comps.push({ long_name: '123', types: ['street_number'] });
  return {
    status: 'OK',
    results: [{
      address_components: comps,
      formatted_address: `Rua Teste, 123 - ${cidade}`,
      geometry: { location: ponto, location_type: tipo },
    }],
  };
}

(async () => {
  console.log('\nA conta');

  await caso('até 3 km no PIX é a corrida base: R$ 8,75', () => {
    assert.strictEqual(E.calcularTaxa(R, { km: 2.4, formaPagamento: 'pix' }).total, 8.75);
    assert.strictEqual(E.calcularTaxa(R, { km: 3, formaPagamento: 'pix' }).total, 8.75);
  });

  await caso('5 km no PIX: 8,75 + 2 km × R$ 2 = R$ 12,75', () => {
    assert.strictEqual(E.calcularTaxa(R, { km: 5, formaPagamento: 'pix' }).total, 12.75);
  });

  await caso('km quebrado é proporcional: 4,5 km = 8,75 + 3,00 = R$ 11,75', () => {
    assert.strictEqual(E.calcularTaxa(R, { km: 4.5, formaPagamento: 'pix' }).total, 11.75);
  });

  await caso('no modo km_cheio, 3,2 km já cobra 1 km extra inteiro', () => {
    const r = { ...R, cobrancaKm: 'km_cheio' };
    assert.strictEqual(E.calcularTaxa(r, { km: 3.2, formaPagamento: 'pix' }).total, 10.75);
    assert.strictEqual(E.calcularTaxa(r, { km: 4, formaPagamento: 'pix' }).total, 10.75);
  });

  await caso('cartão e dinheiro têm retorno: + metade da corrida', () => {
    const c = E.calcularTaxa(R, { km: 5, formaPagamento: 'cartao' });
    assert.deepStrictEqual([c.corrida, c.retorno, c.total], [12.75, 6.38, 19.13]);
    assert.strictEqual(E.calcularTaxa(R, { km: 2, formaPagamento: 'dinheiro' }).total, 13.13);
  });

  await caso('chuva soma o extra fixo, sem entrar no retorno', () => {
    const c = E.calcularTaxa(R, { km: 2, formaPagamento: 'dinheiro', chovendo: true });
    assert.deepStrictEqual([c.corrida, c.retorno, c.chuva, c.total], [8.75, 4.38, 3, 16.13]);
  });

  console.log('\nO caminho até o número');

  await caso('endereço com número: geocodifica, mede a rota e cobra', async () => {
    const http = httpFalso({ geo: geoOk(aLeste(4)), rotaKm: 5 });
    const r = await E.calcularEntrega({ endereco: 'Rua Teste, 123', formaPagamento: 'pix', regra: R, loja: LOJA, chave: 'k', http });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.km, 5);
    assert.strictEqual(r.taxa, 12.75);
  });

  await caso('sem chave do Google: desligado (fica no cálculo da equipe)', async () => {
    const r = await E.calcularEntrega({ endereco: 'Rua Teste, 123', formaPagamento: 'pix', regra: R, loja: LOJA, chave: '' });
    assert.strictEqual(r.motivo, 'desligado');
  });

  await caso('sem número nenhum: nem chama o mapa', async () => {
    const http = httpFalso({});
    const r = await E.calcularEntrega({ endereco: 'Rua das Flores, perto do mercado', formaPagamento: 'pix', regra: R, loja: LOJA, chave: 'k', http });
    assert.strictEqual(r.motivo, 'sem_numero');
    assert.strictEqual(http.chamadas.length, 0);
  });

  await caso('mapa achou só o meio da rua: recusa (seria chute de até R$ 6)', async () => {
    const http = httpFalso({ geo: geoOk(aLeste(2), { tipo: 'GEOMETRIC_CENTER', numero: false }), rotaKm: 3 });
    const r = await E.calcularEntrega({ endereco: 'Av. Brasil 9999', formaPagamento: 'pix', regra: R, loja: LOJA, chave: 'k', http });
    assert.strictEqual(r.motivo, 'impreciso');
  });

  await caso('rua com o mesmo nome em outra cidade: recusa', async () => {
    const http = httpFalso({ geo: geoOk(aLeste(2), { cidade: 'Cianorte' }), rotaKm: 3 });
    const r = await E.calcularEntrega({ endereco: 'Rua Teste 123', formaPagamento: 'pix', regra: R, loja: LOJA, chave: 'k', http });
    assert.strictEqual(r.motivo, 'fora_da_cidade');
  });

  await caso('rota menor que a linha reta é impossível: vai pra equipe', async () => {
    const http = httpFalso({ geo: geoOk(aLeste(4)), rotaKm: 2 });
    const r = await E.calcularEntrega({ endereco: 'Rua Teste 123', formaPagamento: 'pix', regra: R, loja: LOJA, chave: 'k', http });
    assert.strictEqual(r.motivo, 'rota_estranha');
  });

  await caso('mais longe que o limite: vai pra equipe', async () => {
    const http = httpFalso({ geo: geoOk(aLeste(10)), rotaKm: 14 });
    const r = await E.calcularEntrega({ endereco: 'Rua Teste 123', formaPagamento: 'pix', regra: R, loja: LOJA, chave: 'k', http });
    assert.strictEqual(r.motivo, 'longe');
  });

  await caso('rota fora do ar: erro, nunca um valor inventado', async () => {
    const http = httpFalso({ geo: geoOk(aLeste(2)), falharRota: true });
    const r = await E.calcularEntrega({ endereco: 'Rua Teste 123', formaPagamento: 'pix', regra: R, loja: LOJA, chave: 'k', http });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.motivo, 'erro');
  });

  await caso('localização do WhatsApp: usa o ponto exato, sem geocodificar', async () => {
    const p = aLeste(2);
    const http = httpFalso({ rotaKm: 2.6 });
    const endereco = `📍 [Localização compartilhada]: https://www.google.com/maps?q=${p.lat},${p.lng}`;
    const r = await E.calcularEntrega({ endereco, formaPagamento: 'pix', regra: R, loja: LOJA, chave: 'k', http });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.ok(!http.chamadas.some(u => u.includes('geocode')));
    assert.strictEqual(r.taxa, 8.75);
  });

  await caso('chuva automática: chovendo soma o extra', async () => {
    E._zerarCacheChuva();
    const http = httpFalso({ geo: geoOk(aLeste(2)), rotaKm: 2.5, chuva: { precipitation: 1.2, weather_code: 63 } });
    const r = await E.calcularEntrega({ endereco: 'Rua Teste 123', formaPagamento: 'pix', regra: R, loja: LOJA, chave: 'k', http });
    assert.strictEqual(r.chovendo, true);
    assert.strictEqual(r.taxa, 11.75);
  });

  await caso('garoa fraca não é chuva', async () => {
    E._zerarCacheChuva();
    const chovendo = await E.estaChovendo(LOJA, { http: httpFalso({ chuva: { precipitation: 0.1, weather_code: 51 } }) });
    assert.strictEqual(chovendo, false);
  });

  await caso('endereço ganha a cidade quando o cliente não diz', () => {
    assert.strictEqual(E.limparEndereco('Rua Teste, 123'), 'Rua Teste, 123, Umuarama - PR');
    assert.strictEqual(E.limparEndereco('Rua Teste, 123 - Umuarama'), 'Rua Teste, 123 - Umuarama');
  });

  console.log('\nQuando a taxa automática tem que ser refeita');
  const { camposQueZeramTaxa } = require('../src/services/supabase');
  const atual = { taxa_status: 'automatica', endereco: 'Rua Teste, 123', forma_pagamento: 'pix' };

  await caso('mudou o endereço: zera', () => {
    assert.ok(camposQueZeramTaxa(atual, { endereco: 'Rua Outra, 50' }));
  });
  await caso('mesmo endereço com outra pontuação: NÃO zera (não reenvia o resumo à toa)', () => {
    assert.strictEqual(camposQueZeramTaxa(atual, { endereco: 'rua teste 123' }), null);
  });
  await caso('trocou PIX por cartão: zera (o retorno entra no preço)', () => {
    assert.ok(camposQueZeramTaxa(atual, { forma_pagamento: 'cartao' }));
  });
  await caso('taxa digitada pela equipe: nunca é zerada aqui', () => {
    assert.strictEqual(camposQueZeramTaxa({ ...atual, taxa_status: 'definida' }, { endereco: 'Rua Outra, 50' }), null);
  });

  console.log(`\n${ok} ok${process.exitCode ? ' — COM FALHAS' : ''}\n`);
})();
