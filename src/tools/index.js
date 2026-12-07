'use strict';

const db = require('../services/supabase');
const { descreverFaltando, parseItens, montarResumoFinal, avaliarRascunho, calcularSubtotal, calcularTotais, normalizar } = require('../utils/pedido');
const { PAUSA_ATENDENTE_MS, fmtBRL } = require('../config');
const { normalizarTipoEntrega, normalizarFormaPagamento } = require('../utils/intencao');

// Ordem das categorias: comida primeiro, bebidas/condimentos por último
const ORDEM_CATEGORIA = { 'marmitex': 0, 'combos': 1, 'combo': 1, 'maioneses': 8, 'bebidas': 9 };
function prioridadeCategoria(cat) {
  const k = String(cat || '').toLowerCase().trim();
  return ORDEM_CATEGORIA[k] ?? 5;
}

// ─── DEFINIÇÃO DAS TOOLS (formato OpenAI function calling) ───────────────────

// Cada tool é declarada uma vez aqui e embrulhada no formato da API logo
// abaixo — assim nome, descrição e schema ficam legíveis sem o aninhamento.
const DEFINICOES = [
  {
    name: 'buscar_itens_do_dia',
    description: 'O QUE VAI NA MARMITA HOJE: as carnes e os acompanhamentos do dia, com os preços dos tamanhos. É ISTO que o cliente quer quando pede "cardápio", "o que tem hoje" ou diz que quer fazer um pedido. Use esta tool nesses casos — não a buscar_cardapio.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'buscar_cardapio',
    description: 'Lista COMPLETA da loja (bebidas, sorvetes, doces — mais de 100 itens). Use SOMENTE quando o cliente perguntar por algo que não é marmita: uma bebida, sobremesa ou item específico ("tem Coca 2L?", "quais refrigerantes?", "tem sorvete?"). NUNCA use para responder "cardápio" ou "quero fazer um pedido" — para isso use buscar_itens_do_dia.',
    parameters: {
      type: 'object',
      properties: {
        categoria: {
          type: 'string',
          description: 'Filtra por uma categoria: Bebidas, Sorvetes, Doces, Refeições, Outros. Use SEMPRE que souber do que o cliente está falando — mandar a lista inteira afoga o cliente e derruba a conversão.',
        },
        busca: {
          type: 'string',
          description: 'Procura por nome (ex: "coca", "guaraná", "açaí"). Use quando o cliente citar um item específico.',
        },
      },
      required: [],
    },
  },
  {
    name: 'info_restaurante',
    description: 'Retorna chave PIX, endereço, horário, PRAZO de entrega e retirada, status (aberta/fechada) e o contato para assuntos que não são pedido. Use para enviar PIX, responder horário, responder "quanto tempo demora?" e encaminhar assunto fora do cardápio.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'salvar_dados_pedido',
    description: 'Salva/atualiza os dados do pedido no rascunho. Chame SEMPRE que coletar qualquer informação (itens, nome, entrega, endereço, pagamento) — pode chamar com um campo só, ou sem nenhum campo apenas para consultar o estado atual. O retorno diz o que ainda falta e, quando estiver tudo completo, entrega o RESUMO FINAL já pronto para você copiar. NÃO precisa enviar tudo de uma vez.',
    parameters: {
      type: 'object',
      properties: {
        nome_cliente: { type: 'string', description: 'Nome do cliente' },
        itens: {
          type: 'array',
          description: 'Lista COMPLETA dos itens do pedido (substitui a lista anterior inteira, não é acréscimo). Use os NOMES EXATOS do cardápio. O preço é preenchido pelo sistema.',
          items: {
            type: 'object',
            properties: {
              nome:            { type: 'string', description: 'Nome do produto exatamente como no cardápio' },
              quantidade:      { type: 'number' },
              carnes:          { type: 'array', items: { type: 'string' }, description: 'SÓ pra item de Marmitex: carnes escolhidas (máx 2), nomes exatos de buscar_itens_do_dia.' },
              acompanhamentos: { type: 'array', items: { type: 'string' }, description: 'SÓ pra item de Marmitex: acompanhamentos escolhidos (máx 6), nomes exatos de buscar_itens_do_dia.' },
              observacao:      { type: 'string', description: 'Pedido específico SÓ deste item (ex: "sem cebola", "sem gelo", "ponto da carne bem passado"). Vai direto pra cozinha na notinha impressa.' },
            },
            required: ['nome', 'quantidade'],
          },
        },
        observacao_geral: { type: 'string', description: 'Observação do pedido como um todo, não ligada a um item específico (ex: "tocar a campainha", "cão solto no quintal", "levar troco pra R$ 100", "apto 302, interfone quebrado"). Vai direto pra cozinha/entregador na notinha impressa — capture SEMPRE que o cliente falar algo assim.' },
        itens_brinde: {
          type: 'array',
          description: 'SÓ use quando o cliente tiver cupom de BRINDE ativo (informado no contexto). São os itens de cortesia que ele escolheu. Use os NOMES EXATOS do cardápio. O sistema zera o preço automaticamente.',
          items: {
            type: 'object',
            properties: {
              nome:       { type: 'string', description: 'Nome do produto exatamente como no cardápio' },
              quantidade: { type: 'number' },
            },
            required: ['nome', 'quantidade'],
          },
        },
        combo: {
          type: 'string',
          description: 'Nome do combo escolhido pelo cliente, exatamente como apareceu em buscar_itens_do_dia (ex: "Almoço de Dois"). Envie SÓ quando o cliente aceitar um combo, e nesse caso o campo "itens" tem que conter EXATAMENTE a composição daquele combo (as marmitas com as carnes/acompanhamentos que ele escolheu, mais as sobremesas e bebidas do combo). Se a composição não bater, o sistema cobra pelo preço avulso. Para desfazer o combo, envie string vazia.',
        },
        tipo_entrega:    { type: 'string', enum: ['delivery', 'retirada'] },
        endereco:        { type: 'string', description: 'Endereço completo (só se delivery)' },
        forma_pagamento: { type: 'string', enum: ['pix', 'dinheiro', 'cartao'] },
        troco_para:      {
          type: 'number',
          description: 'SÓ quando forma_pagamento for "dinheiro". É a nota com que o cliente vai pagar (ex: 100 se ele disser "troco pra 100"). Se ele disser que tem o valor certo ou que não precisa de troco, envie 0. NUNCA envie o valor do troco calculado — envie a nota que ele vai entregar. Quem calcula o troco é o sistema.',
        },
      },
      required: [],
    },
  },
  {
    name: 'atualizar_status_pedido',
    description: 'Atualiza o status do pedido. Use "preparando" após confirmar comprovante PIX.',
    parameters: {
      type: 'object',
      properties: { novo_status: { type: 'string', enum: ['preparando', 'cancelado'] } },
      required: ['novo_status'],
    },
  },
  {
    name: 'chamar_atendente',
    description: 'ÚLTIMO RECURSO. Chama um atendente humano E PAUSA seu atendimento por 10 minutos — a conversa para de verdade, então cada chamada sem necessidade é um cliente esperando à toa e uma venda que esfria. Use SOMENTE em: (1) reclamação sobre comida ou entrega que já saiu; (2) alterar ou cancelar pedido JÁ CONFIRMADO; (3) cobrança, valor pago errado, reembolso, nota fiscal; (4) cliente irritado ou pedindo o dono; (5) pergunta sobre pedido de outro dia; (6) Convênio Chapelão — cliente quer saber do convênio com empresas ou levar o Chapelão pra empresa onde trabalha (motivo começando por "🤝 [CONVÊNIO]"). ⛔ NÃO chame para: nome de item que não bate com o cardápio (confirme com o cliente), falta de informação do pedido (pergunte), agendamento ou pedido pra outro dia (recuse com educação), prazo (você já sabe), endereço incompleto (peça rua e número), mudar item antes de confirmar (é só salvar_dados_pedido de novo), assunto fora do cardápio, reserva de espaço, aniversário ou evento (encaminhe para o contato de outros assuntos), "já saiu meu pedido?" / "deu certo?" sobre pedido de HOJE (responda com PEDIDOS DE HOJE do contexto), prêmio/brinde pra um pedido que já foi feito ou pelo iFood (explique que vale no próximo pedido pelo WhatsApp), cliente esperando o valor da entrega (diga que está confirmando — o sistema avisa sozinho). Nesses casos você tem uma saída melhor que chamar humano: PERGUNTAR ao cliente.',
    parameters: {
      type: 'object',
      properties: {
        motivo: { type: 'string', description: 'Resumo curto e claro do que o cliente precisa/está reclamando, pra o atendente entender rápido sem reler a conversa toda.' },
      },
      required: ['motivo'],
    },
  },
];

// ─── EXECUTOR ─────────────────────────────────────────────────────────────────

async function executarTool(nome, args, contexto = {}) {
  const { telefone, ofertaAtiva } = contexto;

  switch (nome) {

    case 'buscar_cardapio': {
      let produtos = await db.buscarProdutos();
      if (!produtos.length) return 'Cardápio indisponível no momento.';

      // Filtros: mandar 100+ itens no WhatsApp afoga o cliente e mata a
      // conversa. A marmita do dia tem tool própria (buscar_itens_do_dia);
      // aqui é só pra bebida/sobremesa, e quase sempre com filtro.
      if (args.busca) {
        const alvo = normalizar(args.busca);
        produtos = produtos.filter(p => normalizar(p.nome).includes(alvo));
        if (!produtos.length) {
          return `Nenhum produto encontrado com "${args.busca}". Pergunte ao cliente o nome de outro jeito, ou ofereça uma categoria (Bebidas, Sorvetes, Doces).`;
        }
      }
      if (args.categoria) {
        const alvo = normalizar(args.categoria);
        const filtrados = produtos.filter(p => normalizar(p.categoria || '') === alvo);
        if (filtrados.length) produtos = filtrados;
      }

      // Sem filtro nenhum e com o catálogo inteiro na mão: não despeja. Devolve
      // o mapa das categorias pra o agente perguntar o que a pessoa quer.
      if (!args.busca && !args.categoria && produtos.length > 25) {
        const porCat = {};
        for (const p of produtos) {
          const c = (p.categoria || 'Outros').trim();
          porCat[c] = (porCat[c] || 0) + 1;
        }
        const lista = Object.entries(porCat)
          .sort((a, b) => prioridadeCategoria(a[0]) - prioridadeCategoria(b[0]))
          .map(([c, n]) => `${c} (${n} itens)`).join(', ');
        return `A loja tem ${produtos.length} itens além da marmita: ${lista}.\n\n` +
          `NÃO liste isso tudo pro cliente. Se ele quer a marmita do dia, use buscar_itens_do_dia. ` +
          `Se quer bebida ou sobremesa, chame esta tool de novo com o parâmetro "categoria" ou "busca" — ` +
          `ou pergunte a ele com duas opções concretas ("Coca ou Guaraná?").`;
      }

      const cats = {};
      for (const p of produtos) {
        const c = (p.categoria || 'Outros').trim();
        (cats[c] = cats[c] || []).push(p);
      }

      const ordenadas = Object.keys(cats).sort((a, b) => prioridadeCategoria(a) - prioridadeCategoria(b));

      // Formato WhatsApp: *negrito* pra categoria, SEM markdown de header (### não
      // renderiza no WhatsApp, vira texto literal feio) e sem peso/gramagem na
      // linha do preço — isso fica só na seção de detalhes internos abaixo.
      let txt = '🍽️ *Cardápio Chapelão*\n\n';
      for (const cat of ordenadas) {
        txt += `*${cat}*\n`;
        for (const p of cats[cat]) {
          const preco = db.precoFinal(p);
          txt += `🔸 ${p.nome.trim()} — ${fmtBRL(preco)}\n`;
        }
        txt += '\n';
      }

      const detalhes = produtos.filter(p => p.descricao);
      if (detalhes.length) {
        txt += '---\n[USO INTERNO — não repita isso pro cliente, é só pra você responder SE ele perguntar peso/detalhe de um item específico]\n';
        txt += detalhes.map(p => `${p.nome.trim()}: ${p.descricao}`).join('\n');
      }

      return txt.trim();
    }

    case 'buscar_itens_do_dia': {
      // Esta é a resposta de "cardápio". Quem pergunta o cardápio de uma
      // marmitaria quer saber o que vai NA MARMITA hoje — não os 112 itens da
      // loja. Por isso as carnes, os acompanhamentos e os PREÇOS dos tamanhos
      // vêm juntos numa mensagem só: o cliente decide sem precisar perguntar
      // "e quanto custa?".
      const [itens, produtos, combos] = await Promise.all([
        db.buscarItensDoDia(),
        db.buscarProdutos(),
        db.buscarCombos(),
      ]);

      const marmitas = produtos
        .filter(p => (p.categoria || '').trim().toLowerCase() === 'marmitex')
        .sort((a, b) => db.precoFinal(a) - db.precoFinal(b));

      const linhasPreco = marmitas.length
        ? '\n💰 *Avulsas:*\n' + marmitas.map(p => `🍱 ${p.nome.trim()} — ${fmtBRL(db.precoFinal(p))}`).join('\n')
          + '\n_(entrega à parte — 100% do valor vai pro entregador)_'
        : '';

      // Os combos SAÍRAM do cardápio que vai pro cliente: eram enviados em toda
      // apresentação e praticamente ninguém pedia — virou bloco que a pessoa
      // pula, alongando a mensagem no momento em que ela só quer decidir o
      // almoço.
      //
      // Mas continuam existindo e vendáveis. A composição e o preço seguem indo
      // pro agente aqui embaixo, na instrução interna, porque ele ainda precisa
      // citar o combo certo quando o cliente PERGUNTA ou quando pedir 2+
      // marmitas (REGRA 3) — e o prompt proíbe citar preço de memória. Sem esses
      // dados, a alternativa do agente seria inventar valor, que é o pior erro
      // que este sistema pode cometer.
      //
      // ⚠️ Em qualquer menção, o subsídio é um TETO (R$ 6 no Almoço Resolvido),
      // não entrega grátis: a entrega daqui passa disso com facilidade, e
      // prometer grátis pra cobrar a diferença no resumo é o pior desfecho.
      const combosParaOAgente = combos.length
        ? ' COMBOS DISPONÍVEIS (não envie isto no cardápio — use só se o cliente perguntar ou no caso da REGRA 3): '
          + combos.map(c => {
              const desc = c.itens
                .map(i => `${i.quantidade > 1 ? `${i.quantidade} ` : ''}${i.rotulo}`)
                .join(' + ');
              const teto = Number(c.subsidio_frete_max) > 0
                ? `, a casa cobre até ${fmtBRL(c.subsidio_frete_max)} da entrega`
                : '';
              return `${c.nome}: ${desc}, ${fmtBRL(c.preco)}${teto}`;
            }).join(' | ')
          + '.'
        : '';

      if (!itens) {
        return 'Hoje ainda não há itens marcados no cardápio do dia. Avise o cliente com naturalidade que a equipe está finalizando o cardápio de hoje e chame chamar_atendente para alguém confirmar o que tem.'
          + (linhasPreco ? `\n\n(Os preços continuam valendo: ${marmitas.map(p => `${p.nome.trim()} ${fmtBRL(db.precoFinal(p))}`).join(', ')})` : '');
      }

      const acompanhamentos = [...itens.base, ...itens.acompanhamento];
      if (!itens.carne.length && !acompanhamentos.length) {
        return 'Hoje ainda não há itens marcados no cardápio do dia. Avise o cliente e chame chamar_atendente.';
      }

      let txt = '🍲 *Marmita de hoje*\n\n';
      if (itens.carne.length) txt += `🥩 *Carnes* (escolha até 2):\n${itens.carne.join(' · ')}\n\n`;
      if (acompanhamentos.length) txt += `🍚 *Acompanhamentos* (escolha até 6):\n${acompanhamentos.join(' · ')}\n`;
      txt += linhasPreco;

      return txt.trim() +
        '\n\n[INSTRUÇÃO INTERNA — não repita nada desta linha pro cliente: repasse a mensagem acima como ela está e termine com a pergunta "É pra uma pessoa ou pra mais de uma?". Não liste o resto da loja.' +
        ' NÃO mencione combo aqui: o cardápio não traz mais combo, e oferecer agora é o empurrão de venda que a casa tirou de propósito. Combo só entra se o cliente perguntar ou no caso da REGRA 3 (2+ marmitas, ou 1 Grande).' +
        combosParaOAgente +
        ' O cliente fala como gente, não como cardápio: "porco" é a carne suína do dia (paleta, pernil, lombo, costelinha), "boi"/"carne" é a bovina (bife, costela, almôndega, patinho), "frango" é a de ave (coxa, sobrecoxa, filé). Faça essa tradução VOCÊ, em silêncio, e confirme de forma natural — "boa, hoje o porco é paleta suína assada ✅".' +
        ' Só pergunte se houver DUAS ou mais opções do mesmo tipo na lista de hoje; nesse caso pergunte qual das duas. Nunca chame atendente por causa disso, e nunca responda que não temos uma carne que está na lista acima com outro nome.' +
        ' SALADA TEM TODO DIA, mesmo que não apareça na lista acima. Se o cliente perguntar ou pedir salada, confirme que sim e inclua nos acompanhamentos dele. Nunca diga que não tem, nunca chame atendente por causa de salada.' +
        ' EXCEÇÃO À REGRA DE REPASSAR: se o cliente fez uma pergunta específica ("tem dobradinha hoje?", "tem feijoada?", "qual o peixe?"), RESPONDA a pergunta em uma frase usando esta lista ("tem sim, a dobradinha tá no cardápio de hoje 😋") e emende a escolha do tamanho — não cole o cardápio inteiro por cima da pergunta dele. Se ele já mandou o pedido montado (carnes, acompanhamentos, tamanho), NÃO reenvie o cardápio: salve com salvar_dados_pedido.]';
    }

    case 'info_restaurante': {
      const info = await db.buscarInfo();
      return JSON.stringify({
        nome: info.nome || 'Restaurante Chapelão',
        endereco: info.endereco || '',
        chave_pix: info.chave_pix || '',
        pix_titular: info.pix_titular || '',
        pix_banco: info.pix_banco || '',
        observacao_pix: 'Ao mandar a chave, diga também o nome do titular e o banco. Cliente que não reconhece o nome na tela do banco desiste de pagar.',
        horario: info.horario || 'Seg a Sáb, 11h às 14h',
        loja_aberta: String(info.loja_aberta) !== 'false',
        // Não existe taxa fixa nem frete grátis. Cada endereço é calculado
        // pela distância de carro, e o valor só existe depois que a forma de
        // pagamento for conhecida (dinheiro/cartão têm retorno do entregador).
        observacao_frete: 'NUNCA diga um valor de entrega por conta própria. A entrega é calculada pelo sistema pela distância até o endereço. Peça o endereço com número e a forma de pagamento; o sistema calcula na hora e te entrega o valor pronto.',
        pedido_minimo_reais: Number(info.pedido_minimo || 0),
        // Prazo: o agente chamava atendente humano toda vez que perguntavam
        // "quanto tempo demora?", porque essa informação simplesmente não
        // existia em lugar nenhum que ele pudesse consultar.
        prazo_entrega: info.prazo_entrega || '~35 minutos',
        prazo_retirada: info.prazo_retirada || '~20 minutos',
        observacao_prazo: 'Pode informar esse prazo com naturalidade, dizendo que é uma média e depende do movimento. Nunca prometa horário exato.',
        // Assunto que não é comida (currículo, vaga, parceria, aluguel de
        // coisa, telefone de outra unidade) tem dono: encaminhe e siga a
        // conversa, em vez de pausar o atendimento.
        contato_outros_assuntos: info.contato_outros_assuntos || '',
      });
    }

    case 'salvar_dados_pedido': {
      if (!telefone) return 'ERRO: telefone não disponível no contexto.';

      const campos = {};
      // Avisos gerados aqui (valor que não deu pra entender) e entregues à LLM
      // junto dos avisos da validação de itens, mais abaixo.
      const avisosExtras = [];
      if (args.nome_cliente)    campos.nome_cliente    = args.nome_cliente;
      if (args.itens)           campos.itens           = args.itens;
      if (args.itens_brinde)    campos.itens_brinde    = args.itens_brinde;
      // A tool declara enum em inglês ('delivery'), mas o modelo conversa em
      // português e às vezes manda "entrega" — que entrava cru no banco e
      // quebrava tudo que compara com 'delivery' (taxa, resumo, total).
      if (args.tipo_entrega) {
        const tipo = normalizarTipoEntrega(args.tipo_entrega);
        if (tipo) campos.tipo_entrega = tipo;
        else avisosExtras.push(`Não entendi "${args.tipo_entrega}" como tipo de entrega. Pergunte ao cliente se é entrega ou retirada.`);
      }
      if (args.endereco)        campos.endereco        = args.endereco;
      if (args.forma_pagamento) {
        const forma = normalizarFormaPagamento(args.forma_pagamento);
        if (forma) campos.forma_pagamento = forma;
        else avisosExtras.push(`Não entendi "${args.forma_pagamento}" como forma de pagamento. Pergunte se é PIX, dinheiro ou cartão.`);
      }
      if (args.observacao_geral) campos.observacao = args.observacao_geral;
      // troco 0 é resposta válida ("tenho o valor certo") — por isso o teste é
      // contra null/undefined, não contra "valor falsy".
      if (args.troco_para != null) campos.troco_para = Math.max(0, Number(args.troco_para) || 0);

      // Nome sem perguntar: o do último pedido, ou o do WhatsApp quando parece
      // nome de gente. Só pede se nenhum dos dois servir (avaliarRascunho
      // continua exigindo nome — a comanda precisa de um).
      // Estado de antes desta chamada: decide o nome automático e se algo
      // mudou de verdade (ver "nada mudou" mais abaixo).
      const antes = await db.carregarRascunho(telefone).catch(() => null);
      if (!campos.nome_cliente) {
        const atual = antes;
        if (!atual?.nome_cliente && (campos.itens || parseItens(atual?.itens).length)) {
          let nome = null;
          try { nome = await db.nomeConhecido(telefone, contexto.pushName); } catch { /* segue sem nome: o agente pergunta */ }
          if (nome) campos.nome_cliente = nome;
        }
      }

      // Combo vem pelo nome que o cliente viu no cardápio; o que é gravado é o
      // id. Nome desconhecido não vira combo silenciosamente — o agente é
      // avisado, senão o cliente ouviria um preço de combo que não existe.
      let comboDesconhecido = null;
      if (args.combo != null) {
        const alvo = normalizar(args.combo);
        if (!alvo) {
          campos.combo_id = null;
        } else {
          const achado = (await db.buscarCombos()).find(
            c => normalizar(c.nome) === alvo || normalizar(c.slug) === alvo
          );
          if (achado) campos.combo_id = achado.id;
          else comboDesconhecido = args.combo;
        }
      }

      // Chamada sem nenhum campo é legítima: é assim que o agente pede o
      // RESUMO_FINAL_TEXTO_EXATO quando o pedido já estava completo antes
      // desta mensagem (ex.: cliente disse "e aí, quanto ficou?").
      let rascunho, avaliacao, naoEncontrados = [], avisos = [];
      if (Object.keys(campos).length) {
        ({ rascunho, avaliacao, naoEncontrados, avisos } = await db.atualizarRascunho(telefone, campos));
      } else {
        rascunho = await db.carregarRascunho(telefone);
        if (!rascunho) {
          return 'Nenhum pedido em andamento e nenhum campo enviado. Comece coletando os itens com o cliente.';
        }
        avaliacao = avaliarRascunho(rascunho);
      }

      const itens = parseItens(rascunho.itens);
      const brindes = parseItens(rascunho.itens_brinde);
      const comboAtivo = rascunho.combo_id
        ? (await db.buscarCombos()).find(c => c.id === rascunho.combo_id) || null
        : null;

      // Primeiro sinal real de interesse (carrinho montado) — alimenta a tag do cliente
      if (itens.length) db.marcarInteresse(telefone).catch(() => {});

      const resumo = {
        salvo: true,
        itens: itens.map(i => `${i.quantidade}x ${i.nome}${i.observacao ? ` (${i.observacao})` : ''} (${fmtBRL(i.preco_unitario)} cada)`),
        brindes: brindes.length ? brindes.map(b => `${b.quantidade}x ${b.nome} (cortesia)`) : undefined,
        nome: rascunho.nome_cliente || null,
        tipo_entrega: rascunho.tipo_entrega || null,
        endereco: rascunho.endereco || null,
        forma_pagamento: rascunho.forma_pagamento || null,
        observacao_geral: rascunho.observacao || null,
        troco_para: rascunho.troco_para == null
          ? null
          : (Number(rascunho.troco_para) === 0 ? 'não precisa de troco' : fmtBRL(rascunho.troco_para)),
      };

      const todosAvisos = [...(avisos || []), ...avisosExtras];
      if (todosAvisos.length) resumo.AVISOS = todosAvisos;

      if (comboAtivo) {
        resumo.combo = `${comboAtivo.nome} — ${fmtBRL(comboAtivo.preco)} (entrega por nossa conta até ${fmtBRL(comboAtivo.subsidio_frete_max)})`;
      }
      if (comboDesconhecido) {
        resumo.ATENCAO_combo_inexistente = `Não existe combo chamado "${comboDesconhecido}". Use o nome exato que veio em buscar_itens_do_dia, ou siga com os itens avulsos. NÃO prometa preço de combo pro cliente.`;
      }

      // ── Munição de venda, já calculada ──────────────────────────────────
      // O agente não faz conta: ele recebe o número pronto. O subtotal aqui é
      // SEM taxa de propósito — a taxa ainda não existe nesta altura, e citar
      // um total incompleto foi o bug que originou todo este sistema.
      if (itens.length && !avaliacao.completo) {
        resumo.subtotal_ate_agora_sem_taxa = fmtBRL(calcularSubtotal(itens));
      }

      // ── Taxa de entrega ─────────────────────────────────────────────────
      // Dispara assim que dá: delivery + endereço + forma de pagamento. A
      // forma de pagamento é pré-requisito porque no dinheiro e no cartão o
      // entregador volta à loja, e o retorno entra no preço. O sistema calcula
      // sozinho pela distância; só se o mapa não resolver a equipe é chamada.
      {
        // A decisão e a abertura são do banco; aqui só se traduz o resultado
        // pra LLM. O ponto é nunca mais dizer "já estamos calculando" quando
        // nada foi aberto — o agente repetiu isso três vezes pra uma cliente
        // que acabou pagando sozinha, sem nunca receber um total.
        const taxa = await db.garantirPedidoDeTaxa({ ...rascunho, telefone });

        if (taxa.estado === 'calculada') {
          // A taxa acabou de entrar: recalcula a etapa, que pode ter virado
          // aguardando_confirmacao — aí o bloco do resumo, mais abaixo, já sai
          // com o total certo nesta mesma resposta.
          ({ rascunho, avaliacao } = await db.atualizarRascunho(telefone, {}));
        }

        if (taxa.estado === 'endereco_incompleto') {
          resumo.TAXA_ENTREGA = 'O endereço está sem número, e a entrega é calculada pela distância até a casa. Peça o número da casa (e o bairro, se ele não disse). Se ele disser que não tem número, peça pra mandar a localização pelo WhatsApp (clipe 📎 → Localização). NÃO invente valor de entrega.';
        } else if (taxa.estado === 'falta_dado') {
          resumo.TAXA_ENTREGA = `Ainda não dá pra calcular a entrega: falta ${taxa.falta.join(' e ')}. Peça isso agora, numa pergunta só. Não invente valor de entrega.`;
        } else if (taxa.estado === 'aberto' || taxa.estado === 'ja_pedido') {
          resumo.TAXA_ENTREGA = 'A equipe já está calculando a taxa para este endereço. Avise o cliente que você está confirmando o valor da entrega e que já volta com o total fechado — em pouquinho tempo. NÃO chute valor, NÃO mande resumo, NÃO peça confirmação ainda. O sistema manda a mensagem com o total assim que a taxa sair.';
        } else if (taxa.estado === 'falhou') {
          resumo.TAXA_ENTREGA = 'ATENÇÃO: NÃO consegui abrir o cálculo da entrega — ninguém foi avisado no painel. NÃO diga que está calculando e NÃO prometa voltar com o valor, porque não vai. Chame chamar_atendente AGORA, explicando que o cliente está esperando o valor da entrega.';
        }

        // Valor já existe (calculado agora ou antes): entrega o número pronto.
        // Com combo, é o que o CLIENTE paga depois do subsídio.
        if (rascunho.tipo_entrega === 'delivery' && rascunho.taxa_entrega != null) {
          const t = calcularTotais({
            itens: rascunho.itens, tipoEntrega: 'delivery', taxaEntrega: rascunho.taxa_entrega, combo: comboAtivo,
          });
          resumo.entrega_valor = t.taxaEntrega > 0 ? fmtBRL(t.taxaEntrega) : 'por nossa conta';
          if (!avaliacao.completo) {
            resumo.TAXA_ENTREGA = `A entrega pra esse endereço ficou ${t.taxaEntrega > 0 ? fmtBRL(t.taxaEntrega) : 'por nossa conta'}. Se você ainda não disse esse valor ao cliente, diga agora (lembrando que vai 100% pro entregador), junto com a próxima pergunta.`;
          }
        }
      }

      if (naoEncontrados.length) {
        resumo.ATENCAO_itens_nao_encontrados = naoEncontrados;
        resumo.instrucao = `Estes itens NÃO existem no cardápio: ${naoEncontrados.join(', ')}. Confirme com o cliente o nome correto.`;
      }

      if (avaliacao.completo) {
        // O SISTEMA calcula os totais e RENDERIZA o resumo. A LLM não faz conta
        // nem monta esse texto — ela copia. É a mesma função de precificação
        // usada para gravar o pedido depois do SIM, então resumo e pedido
        // confirmado não têm como divergir em nenhum centavo.
        const p = await db.precificarPedido({
          itens: rascunho.itens,
          itensBrinde: rascunho.itens_brinde,
          tipoEntrega: rascunho.tipo_entrega,
          cupom: ofertaAtiva || null,
          taxaEntrega: rascunho.taxa_entrega,
          combo: comboAtivo,
        });

        // A precificação recusa o combo se a composição não bater. Avisar aqui
        // evita o pior caso: o agente já ter prometido o preço do combo e o
        // resumo sair mais caro, sem ninguém entender por quê.
        if (comboAtivo && !p.combo) {
          resumo.ATENCAO_combo_nao_aplicado = `Os itens do pedido não batem com a composição do ${comboAtivo.nome}, então o preço saiu avulso. Confira com o cliente o que ele quer: monte a composição exata do combo, ou siga avulso e NÃO cite mais o preço do combo.`;
        }

        // Regravar o que já estava no pedido ("Pix" com o pagamento já em PIX)
        // devolvia o resumo com ordem de copiar — e o cliente recebia o pedido
        // de confirmação duas vezes. Pedido já pronto + nada mudou = o resumo
        // já está na conversa; o agente só lembra do SIM.
        const CAMPOS_DO_PEDIDO = ['itens', 'itens_brinde', 'tipo_entrega', 'endereco', 'forma_pagamento', 'troco_para', 'combo_id', 'observacao'];
        const normal = (v) => (typeof v === 'string' ? v : JSON.stringify(v ?? null));
        const nadaMudou = Object.keys(campos).length > 0 &&
          antes?.etapa_atual === 'aguardando_confirmacao' &&
          CAMPOS_DO_PEDIDO.every(k => normal(antes?.[k]) === normal(rascunho[k]));
        if (nadaMudou) {
          resumo.status = 'PRONTO_E_RESUMO_JA_ENVIADO';
          resumo.total = fmtBRL(p.total);
          resumo.instrucao_final = 'Nada mudou no pedido e o resumo com o total JÁ foi enviado ao cliente. NÃO reenvie o resumo. Responda em UMA frase curta (respondendo o que ele disse, se for o caso) e termine com "é só me mandar um *SIM* que eu já mando pra cozinha 😊".';
          return JSON.stringify(resumo);
        }

        resumo.status = 'PRONTO_PARA_CONFIRMACAO';
        resumo.subtotal = fmtBRL(p.subtotal);
        resumo.taxa_entrega = fmtBRL(p.taxaEntrega);
        resumo.desconto = fmtBRL(p.desconto);
        resumo.total = fmtBRL(p.total);
        resumo.RESUMO_FINAL_TEXTO_EXATO = montarResumoFinal({
          itens: p.itens,
          brindes: p.brindes,
          tipoEntrega: rascunho.tipo_entrega,
          endereco: rascunho.endereco,
          formaPagamento: rascunho.forma_pagamento,
          trocoPara: rascunho.troco_para,
          totais: p,
          cupomCodigo: ofertaAtiva?.codigo,
          combo: p.combo,
        });
        resumo.instrucao_final =
          'ENVIE O CAMPO RESUMO_FINAL_TEXTO_EXATO COMO SUA RESPOSTA, LETRA POR LETRA, ' +
          'SEM REESCREVER, SEM RECALCULAR NENHUM VALOR, SEM ACRESCENTAR NEM REMOVER LINHAS. ' +
          'Não escreva mais nada antes nem depois. O SISTEMA cria o pedido quando o cliente responder SIM — você NÃO cria.';
      } else {
        resumo.status = 'FALTA_COLETAR';
        resumo.falta = descreverFaltando(avaliacao.faltando);
        resumo.instrucao_final = `Ainda falta coletar: ${descreverFaltando(avaliacao.faltando)}. Continue a conversa naturalmente para obter isso. NÃO apresente resumo nem total agora.`;
      }

      return JSON.stringify(resumo);
    }

    case 'atualizar_status_pedido': {
      if (!telefone) return 'ERRO: telefone não disponível.';
      const pedido = await db.atualizarStatusPedido(telefone, args.novo_status);
      return JSON.stringify({ sucesso: true, numero_pedido: pedido.numero_pedido, novo_status: args.novo_status });
    }

    case 'chamar_atendente': {
      if (!telefone) return 'ERRO: telefone não disponível.';
      const rascunho = await db.carregarRascunho(telefone);
      await db.criarAlertaAtendimento(telefone, rascunho?.nome_cliente, args.motivo);
      // Pausa de 10 minutos: tempo do atendente ver o alerta e assumir. Se ele
      // responder pelo WhatsApp, cada mensagem estende a pausa; se resolver
      // pelo painel, a pausa é liberada na hora, sem esperar o timeout.
      await db.pausarAtendimento(telefone, PAUSA_ATENDENTE_MS, `atendente chamado: ${args.motivo}`);
      return JSON.stringify({
        sucesso: true,
        instrucao: 'Avise o cliente, com tranquilidade e em UMA frase curta, que um atendente humano vai assumir a conversa em instantes. NÃO tente mais resolver isso sozinho, não faça perguntas e não continue o pedido — encerre sua resposta por aqui.',
      });
    }

    default:
      throw new Error(`Tool desconhecida: ${nome}`);
  }
}

const TOOLS = DEFINICOES.map(d => ({ type: 'function', function: d }));

module.exports = { TOOLS, executarTool };
