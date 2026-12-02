'use strict';

// ─── ENTREGA CALCULADA PELA DISTÂNCIA ─────────────────────────────────────────
// Até aqui a taxa era calculada à mão: o agente abria um alerta no painel e o
// cliente esperava alguém digitar o valor (ou os 5 minutos estourarem e entrar
// o padrão de R$ 11). Na revisão de 18/11–01/12, 48 clientes perguntaram o
// preço da entrega e 42 nunca receberam um número. Quando o valor saía, 86%
// fechavam.
//
// A regra é a do entregador (02/12):
//   R$ 8,75 até 3 km · + R$ 2 por km depois disso
//   chuva: + R$ 2,50 a 3 · com retorno: + metade da corrida
//
// "Retorno" é quando o entregador precisa voltar à loja — com a maquininha ou
// com o dinheiro. No PIX não tem retorno. Era isso que a regra antiga dizia
// quando mandava "PIX pelo iFood, dinheiro/cartão por outra plataforma": a
// forma de pagamento mudava o preço. Por isso ela continua sendo pedida ANTES
// do cálculo.
//
// Aqui fica só a parte que fala com o mundo (mapa, rota, clima) e a conta.
// Quem decide quando calcular e onde gravar é garantirPedidoDeTaxa.

const axios = require('axios');

const LOJA_ENDERECO = 'Av. Paraná, 5648 - Zona II, Umuarama - PR, 87502-000';
const CIDADE = 'Umuarama';
const TIMEOUT_MS = 6000;

// Valores de fábrica. Todos podem ser trocados no info_restaurante sem
// publicar código (ver lerRegra em supabase.js).
const REGRA_PADRAO = Object.freeze({
  base: 8.75,          // corrida até kmBase
  kmBase: 3,
  porKm: 2,            // cada km depois do kmBase
  cobrancaKm: 'proporcional', // ou 'km_cheio': 3,2 km cobra 1 km extra inteiro
  retornoFracao: 0.5,  // retorno = metade da corrida
  retornoPagamentos: ['dinheiro', 'cartao'],
  chuva: 'auto',       // 'auto' (consulta o clima), 'sim' ou 'nao'
  chuvaExtra: 3,
  kmMax: 12,           // mais longe que isso não é cobrado sozinho: vai pra equipe
});

const arred = (n) => Math.round(Number(n) * 100) / 100;

// ── A conta ─────────────────────────────────────────────────────────────────
// Pura, sem rede: é ela que decide quanto o cliente paga, então é ela que os
// testes cobrem por inteiro.
function calcularTaxa(regra, { km, formaPagamento, chovendo }) {
  const excedente = Math.max(0, Number(km) - regra.kmBase);
  // 1e-9: 4,00 km não pode virar 2 km cheios por erro de ponto flutuante.
  const kmCobrado = regra.cobrancaKm === 'km_cheio' ? Math.ceil(excedente - 1e-9) : excedente;
  const corrida = arred(regra.base + kmCobrado * regra.porKm);
  const temRetorno = regra.retornoPagamentos.includes(String(formaPagamento || '').toLowerCase());
  const retorno = temRetorno ? arred(corrida * regra.retornoFracao) : 0;
  const chuva = chovendo ? arred(regra.chuvaExtra) : 0;
  return { corrida, retorno, chuva, total: arred(corrida + retorno + chuva) };
}

// ── Distância em linha reta (só pra conferir a rota) ───────────────────────
function kmReta(a, b) {
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Localização compartilhada no WhatsApp chega como link do Maps (evolution.js).
// Com ela não tem o que geocodificar: é o ponto exato.
function coordenadasDoTexto(texto) {
  const m = String(texto || '').match(/[?&]q=(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/);
  return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null;
}

function limparEndereco(texto) {
  let t = String(texto || '')
    .replace(/📍\s*\[Localização compartilhada\]:?/gi, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,—-]+|[\s,—-]+$/g, '');
  if (!new RegExp(CIDADE, 'i').test(t)) t = `${t}, ${CIDADE} - PR`;
  return t;
}

const temNumero = (texto) => /\d/.test(String(texto || '').replace(/https?:\/\/\S+/g, ''));

// ── Endereço → ponto no mapa (Google Geocoding) ────────────────────────────
// O OpenStreetMap foi testado antes e não serve aqui: mandou a própria loja
// pra 12 km do lugar e não conhece número de casa em Umuarama. Cobrar por km
// em cima disso seria chutar com cara de cálculo.
async function geocodificar(endereco, { chave, loja, http = axios }) {
  const params = {
    address: endereco,
    components: 'country:BR|administrative_area:PR',
    region: 'br',
    language: 'pt-BR',
    key: chave,
  };
  if (loja) {
    const d = 0.15; // ~16 km em volta da loja: prefere resultados de Umuarama
    params.bounds = `${loja.lat - d},${loja.lng - d}|${loja.lat + d},${loja.lng + d}`;
  }
  const { data } = await http.get('https://maps.googleapis.com/maps/api/geocode/json', { params, timeout: TIMEOUT_MS });
  if (data.status === 'ZERO_RESULTS') return { ok: false, motivo: 'nao_encontrado' };
  if (data.status !== 'OK') throw new Error(`Geocoding: ${data.status} ${data.error_message || ''}`.trim());

  const r = data.results[0];
  const comp = (tipo) => r.address_components.find(c => c.types.includes(tipo));
  const cidade = comp('administrative_area_level_2')?.long_name || comp('locality')?.long_name || '';
  if (cidade.toLowerCase() !== CIDADE.toLowerCase()) {
    return { ok: false, motivo: 'fora_da_cidade', cidade };
  }
  // Rua sem número cai no MEIO da rua. Numa avenida comprida isso é 2 ou 3 km
  // de erro — R$ 4 a 6 a mais ou a menos. Só serve ponto de casa (ROOFTOP) ou
  // número interpolado na quadra (RANGE_INTERPOLATED).
  const tipoLocal = r.geometry.location_type;
  const pontoBom = ['ROOFTOP', 'RANGE_INTERPOLATED'].includes(tipoLocal);
  if (!pontoBom || (!comp('street_number') && tipoLocal !== 'ROOFTOP')) {
    return { ok: false, motivo: 'impreciso', tipoLocal };
  }
  return {
    ok: true,
    lat: r.geometry.location.lat,
    lng: r.geometry.location.lng,
    formatado: r.formatted_address,
    tipoLocal,
  };
}

// ── Ponto → km de carro (Google Routes) ────────────────────────────────────
async function kmDeCarro(origem, destino, { chave, http = axios }) {
  const ponto = (p) => ({ location: { latLng: { latitude: p.lat, longitude: p.lng } } });
  const { data } = await http.post(
    'https://routes.googleapis.com/directions/v2:computeRoutes',
    { origin: ponto(origem), destination: ponto(destino), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' },
    {
      timeout: TIMEOUT_MS,
      headers: { 'X-Goog-Api-Key': chave, 'X-Goog-FieldMask': 'routes.distanceMeters' },
    }
  );
  const metros = data?.routes?.[0]?.distanceMeters;
  if (!Number.isFinite(metros)) throw new Error('Routes: resposta sem distância');
  return arred(metros / 1000);
}

// ── Está chovendo agora na loja? (Open-Meteo, gratuito, sem chave) ─────────
// Cache de 10 min: chuva não muda a cada mensagem, e o clima não pode virar
// gargalo do atendimento. Falha conta como "não está chovendo" — na dúvida,
// cobra menos, nunca mais.
let cacheChuva = { valor: null, ts: 0 };
async function estaChovendo(loja, { http = axios, agora = Date.now() } = {}) {
  if (cacheChuva.valor !== null && agora - cacheChuva.ts < 10 * 60_000) return cacheChuva.valor;
  try {
    const { data } = await http.get('https://api.open-meteo.com/v1/forecast', {
      params: { latitude: loja.lat, longitude: loja.lng, current: 'precipitation,weather_code', timezone: 'America/Sao_Paulo' },
      timeout: 4000,
    });
    const atual = data?.current || {};
    const codigo = Number(atual.weather_code);
    // Garoa fraca (51–55) não conta. Chuva (61–67), pancadas (80–82) e
    // tempestade (95–99) contam, ou qualquer leitura de 0,5 mm na hora.
    const chovendo = Number(atual.precipitation) >= 0.5 ||
      (codigo >= 61 && codigo <= 67) || (codigo >= 80 && codigo <= 82) || codigo >= 95;
    cacheChuva = { valor: chovendo, ts: agora };
    return chovendo;
  } catch {
    return false;
  }
}

function _zerarCacheChuva() { cacheChuva = { valor: null, ts: 0 }; }

// ── Tudo junto ──────────────────────────────────────────────────────────────
// Nunca lança: devolve { ok:true, taxa, ... } ou { ok:false, motivo }. Quem
// chama decide o que fazer com cada motivo (pedir número ao cliente, ou abrir
// o cálculo manual pra equipe).
async function calcularEntrega({ endereco, formaPagamento, regra, loja, chave, http = axios }) {
  if (!chave) return { ok: false, motivo: 'desligado' };
  if (!loja) return { ok: false, motivo: 'sem_loja' };

  try {
    let destino = coordenadasDoTexto(endereco);
    let formatado = null;
    let origemPonto = 'localizacao';

    if (!destino) {
      if (!temNumero(endereco)) return { ok: false, motivo: 'sem_numero' };
      const g = await geocodificar(limparEndereco(endereco), { chave, loja, http });
      if (!g.ok) return g;
      destino = { lat: g.lat, lng: g.lng };
      formatado = g.formatado;
      origemPonto = g.tipoLocal;
    }

    const reta = kmReta(loja, destino);
    if (reta > regra.kmMax) return { ok: false, motivo: 'longe', km: arred(reta) };

    const km = await kmDeCarro(loja, destino, { chave, http });
    // Rota menor que a linha reta é impossível; 3x maior é rota absurda (ponto
    // do outro lado de um rio, rodovia fechada). Nos dois casos, gente confere.
    if (km < reta * 0.95 || km > Math.max(reta * 3, reta + 3)) {
      return { ok: false, motivo: 'rota_estranha', km, reta: arred(reta) };
    }
    if (km > regra.kmMax) return { ok: false, motivo: 'longe', km };

    const chovendo = regra.chuva === 'sim' || (regra.chuva === 'auto' && await estaChovendo(loja, { http }));
    const conta = calcularTaxa(regra, { km, formaPagamento, chovendo });

    return { ok: true, taxa: conta.total, km, chovendo, ...conta, formatado, origemPonto };
  } catch (err) {
    return { ok: false, motivo: 'erro', erro: err.message };
  }
}

module.exports = {
  LOJA_ENDERECO, REGRA_PADRAO,
  calcularTaxa, calcularEntrega, geocodificar, kmDeCarro, estaChovendo,
  coordenadasDoTexto, limparEndereco, kmReta, _zerarCacheChuva,
};
