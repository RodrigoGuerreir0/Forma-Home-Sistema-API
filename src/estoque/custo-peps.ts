import { Logger } from '@nestjs/common';

/**
 * Custo do estoque pelo método PEPS (primeiro que entra, primeiro que sai).
 *
 * Cada entrada (nota de compra, estoque inicial, devolução de venda) vira um "lote" com o seu custo unitário.
 * As saídas (vendas, baixas manuais, perdas, devoluções ao fornecedor) consomem os lotes mais antigos primeiro,
 * pela data de emissão da nota / data do lançamento. O frete vinculado a uma nota entra no custo do lote daquela nota.
 *
 * O recálculo refaz a fila do zero sempre que algo muda e grava:
 *  - o custo de cada saída (movimentacoes.custo_unitario / custo_total) → é isso que vira o CMV de cada mês;
 *  - o custo médio do que sobrou no estoque (insumos.custo_medio) → valor do estoque = sobra × custo dos lotes que restaram.
 */
const log = new Logger('CustoPEPS');
const FATOR_UN: Record<string, number> = { g: 1, kg: 1000, ml: 1, l: 1000, cm: 1, m: 100, un: 1 };
const FAMILIA_UN: Record<string, string> = { g: 'massa', kg: 'massa', ml: 'volume', l: 'volume', cm: 'comp', m: 'comp', un: 'un' };
/** Quantas unidades atuais do insumo valem 1 unidade antiga. */
function fatorUnidade(antiga: string, ins: any): number {
  if (FAMILIA_UN[antiga] && FAMILIA_UN[antiga] === FAMILIA_UN[ins.unidade]) return FATOR_UN[antiga] / FATOR_UN[ins.unidade];
  if (antiga === 'un' && ins.embalagem_qtd) return ins.embalagem_qtd;
  return 1;
}
const EPS = 1e-9;
const CHAVE_COPIA = 'peps_copia_custos_anteriores';

type Lote = { q: number; c: number };

let cadeia: Promise<any> = Promise.resolve();

/** Recalcula todos os custos pelo PEPS. Uma rodada por vez, na ordem em que foram pedidas. */
export function recalcularPeps(db: any, insumoIds?: string[]): Promise<any> {
  const p = cadeia.catch(() => null).then(() => executar(db, insumoIds));
  cadeia = p;
  return p;
}

/** Para chamar depois de gravar algo: não deixa um erro do recálculo desfazer a operação do usuário. */
export async function recalcularPepsSeguro(db: any, insumoIds?: string[]) {
  try { await recalcularPeps(db, insumoIds); } catch (e: any) { log.error(`Falha ao recalcular o custo PEPS: ${e?.message || e}`); }
}

async function executar(db: any, insumoIds?: string[]) {
  const inicio = Date.now();
  const so = insumoIds && insumoIds.length ? [...new Set(insumoIds)] : null;
  const insumos: any[] = await db.insumo.findMany({ where: so ? { id: { in: so } } : {}, select: { id: true, nome: true, unidade: true, embalagem_qtd: true, estoque_atual: true, custo_medio: true } });
  const movs: any[] = await db.movimentacao.findMany({
    where: so ? { insumo_id: { in: so } } : { insumo_id: { not: null } },
    select: { id: true, data: true, tipo: true, motivo: true, insumo_id: true, quantidade: true, custo_unitario: true, custo_total: true,
      fator_unidade: true, unidade_original: true, nota_venda_id: true, criado_em: true },
  });

  // cópia dos custos antigos (custo médio) antes do primeiro recálculo, para poder comparar ou voltar atrás
  let copia = await db.config.findUnique({ where: { id: CHAVE_COPIA } });
  if (!copia && so) { await executar(db); copia = await db.config.findUnique({ where: { id: CHAVE_COPIA } }); }
  if (!copia) {
    copia = await db.config.create({ data: { id: CHAVE_COPIA, dados: {
      criada_em: new Date().toISOString(),
      movimentacoes: Object.fromEntries(movs.map((m) => [m.id, m.custo_unitario])),
      insumos: Object.fromEntries(insumos.map((i) => [i.id, i.custo_medio])),
    } } });
  }
  // custo do saldo antigo (sem histórico): fica fixo no custo que o insumo tinha antes do PEPS
  const custoAntigo: Record<string, number> = (copia?.dados as any)?.insumos || {};

  // frete vinculado às notas: soma no lote da entrada correspondente
  const fretePorMov: Record<string, number> = {};
  for (const fv of await db.freteVinculo.findMany({ select: { itens: true } })) {
    for (const it of ((fv.itens as any[]) || [])) if (it?.mov_id && it.frete) fretePorMov[it.mov_id] = (fretePorMov[it.mov_id] || 0) + Number(it.frete);
  }
  // devolução de venda volta com o custo que a venda original teve
  const devs: any[] = await db.notaVenda.findMany({ where: { tipo: 'devolucao', chave_referenciada: { not: '' } }, select: { id: true, chave_referenciada: true } });
  const chaves = devs.map((d) => d.chave_referenciada).filter(Boolean);
  const vendas: any[] = chaves.length ? await db.notaVenda.findMany({ where: { chave: { in: chaves } }, select: { id: true, chave: true } }) : [];
  const vendaPorChave = Object.fromEntries(vendas.map((v) => [v.chave, v.id]));
  const vendaDaDevolucao: Record<string, string> = {};
  for (const d of devs) if (vendaPorChave[d.chave_referenciada]) vendaDaDevolucao[d.id] = vendaPorChave[d.chave_referenciada];

  const porInsumo: Record<string, any[]> = {};
  for (const m of movs) (porInsumo[m.insumo_id] ||= []).push(m);

  // custo PEPS de cada venda (por insumo), para as devoluções
  const custoVenda: Record<string, { q: number; v: number }> = {};
  const novos: Record<string, number> = {}; // mov_id -> novo custo_unitario (na unidade gravada na movimentação)
  const custoInsumo: Record<string, number> = {};
  const semEstoque: string[] = [];
  const saldoInicial: string[] = [];

  for (const ins of insumos) {
    const lista = (porInsumo[ins.id] || []).map((m) => {
      // movimentação gravada em outra unidade sem o fator (ex.: rolo/un → metro): converte pela embalagem
      const f = m.fator_unidade ?? (m.unidade_original && m.unidade_original !== ins.unidade ? fatorUnidade(m.unidade_original, ins) : 1);
      return { ...m, f, q: m.quantidade * f };
    });
    // ordem: data; no mesmo dia, entradas antes das saídas; depois a ordem de lançamento
    lista.sort((a, b) => (a.data < b.data ? -1 : a.data > b.data ? 1 : 0) || ((b.q > 0 ? 1 : 0) - (a.q > 0 ? 1 : 0)) || String(a.criado_em).localeCompare(String(b.criado_em)));
    const fila: Lote[] = [];
    // estoque que já existia sem movimentação (dados antigos): entra como primeiro lote, pelo custo que estava
    const somaMovs = lista.reduce((a, m) => a + m.q, 0);
    const diferenca = (ins.estoque_atual || 0) - somaMovs;
    if (diferenca > 1e-6) fila.push({ q: diferenca, c: custoAntigo[ins.id] ?? ins.custo_medio ?? 0 });
    if (Math.abs(diferenca) > 1e-6) saldoInicial.push(`${ins.nome} (${Math.round(diferenca * 1000) / 1000} ${ins.unidade})`);
    const primeiraEntrada = lista.find((m) => m.q > 0);
    let ultimoCusto = fila.length ? fila[0].c : primeiraEntrada ? custoEntrada(primeiraEntrada) : ins.custo_medio || 0;
    let faltou = 0; let primeiraFalta = '';

    function custoEntrada(m: any): number {
      const base = m.custo_unitario / m.f;
      return m.q > EPS ? base + (fretePorMov[m.id] || 0) / m.q : base;
    }

    // saídas que aconteceram sem estoque na fila (nota de compra lançada com data posterior, ou estoque negativo):
    // ficam "devendo" e pegam o custo da próxima entrada que chegar
    const devendo: { m: any; falta: number; valor: number }[] = [];
    const fechar = (m: any, valor: number) => {
      novos[m.id] = (valor / -m.q) * m.f;
      if (m.motivo === 'venda' && m.nota_venda_id) {
        const cv = (custoVenda[`${m.nota_venda_id}|${ins.id}`] ||= { q: 0, v: 0 });
        cv.q += -m.q; cv.v += valor;
      }
    };
    for (const m of lista) {
      if (m.q > EPS) {
        let c = custoEntrada(m);
        if (m.tipo === 'devolucao_venda' && m.nota_venda_id && vendaDaDevolucao[m.nota_venda_id]) {
          const cv = custoVenda[`${vendaDaDevolucao[m.nota_venda_id]}|${ins.id}`];
          if (cv && cv.q > EPS) { c = cv.v / cv.q; novos[m.id] = c * m.f; }
        }
        let q = m.q;
        while (q > EPS && devendo.length) {
          const d = devendo[0];
          const usa = Math.min(d.falta, q);
          d.valor += usa * c; d.falta -= usa; q -= usa;
          if (d.falta <= EPS) { fechar(d.m, d.valor); devendo.shift(); }
        }
        if (q > EPS) fila.push({ q, c });
        ultimoCusto = c;
      } else if (m.q < -EPS) {
        let resta = -m.q;
        let valor = 0;
        while (resta > EPS && fila.length) {
          const l = fila[0];
          const usa = Math.min(l.q, resta);
          valor += usa * l.c;
          l.q -= usa;
          resta -= usa;
          ultimoCusto = l.c;
          if (l.q <= EPS) fila.shift();
        }
        if (resta > EPS) {
          devendo.push({ m, falta: resta, valor });
          faltou += resta; if (!primeiraFalta) primeiraFalta = m.data;
        } else fechar(m, valor);
      }
    }
    // o que ficou devendo até hoje (estoque negativo): usa o último custo conhecido
    for (const d of devendo) fechar(d.m, d.valor + d.falta * ultimoCusto);
    const qFila = fila.reduce((a, l) => a + l.q, 0);
    custoInsumo[ins.id] = qFila > EPS ? fila.reduce((a, l) => a + l.q * l.c, 0) / qFila : ultimoCusto;
    if (faltou > EPS) semEstoque.push(`${ins.nome}: ${Math.round(faltou * 100) / 100} ${ins.unidade} saíram antes da entrada (desde ${primeiraFalta}); estoque hoje ${Math.round((ins.estoque_atual || 0) * 100) / 100}`);
  }

  // grava só o que mudou
  const movPorId = Object.fromEntries(movs.map((m) => [m.id, m]));
  const mudou = Object.entries(novos).filter(([id, c]) => Math.abs((movPorId[id].custo_unitario || 0) - c) > 1e-7);
  for (let i = 0; i < mudou.length; i += 400) {
    const parte = mudou.slice(i, i + 400);
    const casosU = parte.map(() => 'WHEN ? THEN ?').join(' ');
    const casosT = parte.map(() => 'WHEN ? THEN ?').join(' ');
    const params: any[] = [];
    for (const [id, c] of parte) params.push(id, c);
    for (const [id, c] of parte) params.push(id, Math.abs(movPorId[id].quantidade) * c);
    params.push(...parte.map(([id]) => id));
    await db.$executeRawUnsafe(
      `UPDATE movimentacoes SET custo_unitario = CASE id ${casosU} END, custo_total = CASE id ${casosT} END WHERE id IN (${parte.map(() => '?').join(',')})`,
      ...params);
  }
  let insumosMudaram = 0;
  for (const ins of insumos) {
    const c = custoInsumo[ins.id];
    if (c === undefined || !isFinite(c) || Math.abs((ins.custo_medio || 0) - c) <= 1e-9) continue;
    await db.insumo.updateMany({ where: { id: ins.id }, data: { custo_medio: c } });
    insumosMudaram++;
  }
  const r = { movimentacoes_atualizadas: mudou.length, insumos_atualizados: insumosMudaram, insumos_com_saida_sem_estoque: semEstoque,
    insumos_com_saldo_sem_historico: saldoInicial, ms: Date.now() - inicio };
  if (mudou.length || insumosMudaram) log.log(`Recalculado: ${mudou.length} movimentações e ${insumosMudaram} insumos (${r.ms} ms)`);
  return r;
}

/** CMV por mês: custo antigo (custo médio, da cópia) × custo PEPS atual. */
export async function compararCmv(db: any) {
  const copia = await db.config.findUnique({ where: { id: CHAVE_COPIA } });
  const antigos: Record<string, number> = (copia?.dados as any)?.movimentacoes || {};
  const movs: any[] = await db.movimentacao.findMany({ where: { motivo: { in: ['venda', 'devolucao_venda'] }, insumo_id: { not: null } },
    select: { id: true, data: true, motivo: true, quantidade: true, custo_unitario: true } });
  const meses: Record<string, { antes: number; peps: number }> = {};
  for (const m of movs) {
    const s = m.motivo === 'venda' ? 1 : -1;
    const k = String(m.data).slice(0, 7);
    const x = (meses[k] ||= { antes: 0, peps: 0 });
    x.peps += s * Math.abs(m.quantidade) * m.custo_unitario;
    x.antes += s * Math.abs(m.quantidade) * (antigos[m.id] ?? m.custo_unitario);
  }
  return Object.entries(meses).sort().map(([mes, v]) => ({ mes, cmv_custo_medio: Math.round(v.antes * 100) / 100, cmv_peps: Math.round(v.peps * 100) / 100 }));
}
