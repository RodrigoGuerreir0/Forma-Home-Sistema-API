import { PrismaService } from '../prisma.service';
import { round } from '../common/util';
import { RE_TRANSF } from '../financeiro/transferencias';
import { normalizar } from '../financeiro/texto';
import { aliquotaEfetiva, ANALITICAS, canalDaCategoria, Conta, RE_IMOBILIZADO, sugerirConta, SINTETICAS, VIDA_UTIL } from './plano';
import { agruparCartao, calcularDepreciacao, sincronizarImobilizado } from './imobilizado';

/** Uma partida dobrada: débito numa conta, crédito em outra, mesmo valor. */
export type Partida = { data: string; debito: string; credito: string; valor: number; historico: string; origem: string; ref?: string };

export type Config = { inicio: string; abertura_atividade: string | null; receitas_anteriores: Record<string, number> };
export const CONFIG_PADRAO: Config = { inicio: '2026-08-01', abertura_atividade: null, receitas_anteriores: {} };

const fimDoMes = (mes: string) => { const [a, m] = mes.split('-').map(Number); return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10); };
const somaMes = (mes: string, n: number) => { const [a, m] = mes.split('-').map(Number); return new Date(Date.UTC(a, m - 1 + n, 1)).toISOString().slice(0, 7); };
export const mesesEntre = (ini: string, fim: string) => { const out: string[] = []; for (let m = ini.slice(0, 7); m <= fim.slice(0, 7); m = somaMes(m, 1)) out.push(m); return out; };

const GENERICAS_CARTAO = new Set(['cartao', 'cartoes', 'credito', 'banco', 'visa', 'master', 'mastercard', 'elo', 'black', 'platinum', 'gold', 'empresarial', 'pessoa', 'fisica', 'juridica', 'internacional', 'nacional', 'infinite', 'signature']);

/** Cartões e a categoria do extrato bancário que paga a fatura de cada um. */
export async function cartoesDoPagamento(db: any) {
  const cartoes = await db.cartao.findMany();
  const prim: any[] = await db.cartaoLancamento.groupBy({ by: ['cartao_id'], _min: { fatura: true }, where: { pagamento: false } }).catch(() => []);
  const primeira = new Map<string, string>(prim.map((g: any) => [g.cartao_id, g._min.fatura]));
  const cats = await db.categoria.findMany();
  const porCategoria = new Map<string, any>();
  for (const cat of cats) {
    if (!/cart[aã]o de cr[eé]dito/i.test(cat.nome)) continue;
    let escolhido = cartoes.find((c: any) => c.categoria_pagamento_id === cat.id);
    if (!escolhido) {
      const n = ` ${normalizar(cat.nome)} `;
      const notas = cartoes.filter((c: any) => !c.categoria_pagamento_id).map((c: any) => ({
        c, pts: [...new Set(normalizar(`${c.nome} ${c.banco}`).split(' '))].filter((w) => w.length >= 4 && !GENERICAS_CARTAO.has(w) && n.includes(` ${w} `)).length,
      })).filter((x: any) => x.pts > 0).sort((a: any, b: any) => b.pts - a.pts);
      if (notas.length && (notas.length === 1 || notas[0].pts > notas[1].pts)) escolhido = notas[0].c;
    }
    if (escolhido) porCategoria.set(cat.id, { cartao: escolhido, primeira_fatura: primeira.get(escolhido.id) || null });
  }
  return porCategoria;
}

const NOMES_CANAL: Record<string, string> = { '03007331000141': 'Mercado Livre', '35635824000112': 'Shopee', '27415911000136': 'TikTok Shop', '': 'Vendas diretas (sem marketplace)' };
const ORDEM_CANAL = ['03007331000141', '35635824000112', '27415911000136'];

/**
 * Monta os lançamentos contábeis (partidas dobradas) a partir de:
 * extrato bancário, NF-e de venda e devolução, estoque (CMV), DAS do Simples, tarifas de marketplace, depreciação e saldos de abertura.
 */
export class MotorContabil {
  constructor(private readonly prisma: PrismaService) {}
  private get db(): any { return this.prisma as any; }

  async config(): Promise<Config> {
    const c = await this.db.config.findUnique({ where: { id: 'contabil' } });
    return { ...CONFIG_PADRAO, ...((c?.dados as any) || {}) };
  }

  /** Plano de contas completo: fixas + uma conta por banco, por aplicação e por canal de venda. */
  async plano(): Promise<{ contas: Conta[]; bancoConta: Map<string, string>; clienteCanal: Map<string, string>; receitaCanal: Map<string, string> }> {
    const bancos = await this.db.contaBancaria.findMany({ orderBy: [{ banco: 'asc' }, { nome: 'asc' }] });
    const canaisDb = await this.db.canalVenda.findMany();
    const usados = (await this.db.notaVenda.groupBy({ by: ['canal_cnpj'] })).map((x: any) => x.canal_cnpj || '');
    const canais = [...new Set([...ORDEM_CANAL, ...usados.filter((c: string) => c), ...(usados.includes('') ? [''] : [])])];
    const nomeCanal = (c: string) => canaisDb.find((x: any) => x.cnpj === c)?.nome || NOMES_CANAL[c] || `Canal ${c}`;
    const contas: Conta[] = [...SINTETICAS, ...ANALITICAS];
    const bancoConta = new Map<string, string>();
    let nb = 0;
    let na = 0;
    for (const b of bancos) {
      const aplic = b.tipo === 'aplicacao';
      const cod = aplic ? `1.1.1.02.${String(++na).padStart(2, '0')}` : `1.1.1.01.${String(++nb).padStart(2, '0')}`;
      bancoConta.set(b.id, cod);
      contas.push({ codigo: cod, nome: b.nome, natureza: 'D', grupo: 'A' });
    }
    const clienteCanal = new Map<string, string>();
    const receitaCanal = new Map<string, string>();
    canais.forEach((c, i) => {
      const n = c === '' ? '99' : String(i + 1).padStart(2, '0');
      clienteCanal.set(c, `1.1.2.01.${n}`);
      receitaCanal.set(c, `4.1.01.${n}`);
      contas.push({ codigo: `1.1.2.01.${n}`, nome: `${nomeCanal(c)} a receber`, natureza: 'D', grupo: 'A' });
      contas.push({ codigo: `4.1.01.${n}`, nome: `Vendas de produtos – ${nomeCanal(c)}`, natureza: 'C', grupo: 'R', dre: 'receita' });
    });
    contas.sort((a, b) => a.codigo.localeCompare(b.codigo, 'pt-BR', { numeric: true }));
    return { contas, bancoConta, clienteCanal, receitaCanal };
  }

  /** Conta de cada categoria (escolha do usuário ou sugestão). "CLIENTES" vira a conta a receber do canal. */
  async mapa(): Promise<Map<string, { conta: string; sugerida: string; nome: string; sistema: string | null }>> {
    const cats = await this.db.categoria.findMany();
    const escolhas = new Map<string, string>((await this.db.contabilMapa.findMany()).map((m: any) => [m.categoria_id, m.conta]));
    const out = new Map();
    for (const c of cats) {
      const sug = sugerirConta(c.nome, c.sistema);
      out.set(c.id, { conta: escolhas.get(c.id) || sug, sugerida: sug, nome: c.nome, sistema: c.sistema });
    }
    return out;
  }

  /** Receita bruta por mês (NF-e de venda − devoluções + vendas sem nota do extrato), base do Simples Nacional. */
  async receitaBrutaMensal(ate: string): Promise<Record<string, number>> {
    const rows: any[] = await this.db.$queryRawUnsafe(
      `SELECT SUBSTRING(data_emissao,1,7) AS mes, tipo, SUM(valor_total) AS v FROM notas_venda
        WHERE situacao = 'autorizada' AND tipo IN ('venda','devolucao') AND data_emissao <= ? GROUP BY mes, tipo`, ate);
    const out: Record<string, number> = {};
    for (const r of rows) out[r.mes] = round((out[r.mes] || 0) + (r.tipo === 'venda' ? 1 : -1) * Number(r.v), 2);
    return out;
  }

  /** DAS de cada mês pelo Anexo II, com RBT12 (e a regra de início de atividade, LC 123 art. 18 §§ 2º e 3º). */
  async simples(ate: string) {
    const cfg = await this.config();
    const rb = await this.receitaBrutaMensal(ate);
    const semNf = await this.receitasSemNota(ate);
    for (const [m, v] of Object.entries(semNf)) rb[m] = round((rb[m] || 0) + v, 2);
    const todos: Record<string, number> = { ...cfg.receitas_anteriores, ...rb };
    const comReceita = Object.keys(todos).filter((m) => todos[m] > 0).sort();
    const abertura = (cfg.abertura_atividade || comReceita[0] || cfg.inicio).slice(0, 7);
    const meses = mesesEntre(cfg.inicio, ate);
    return meses.map((mes) => {
      const anteriores = Array.from({ length: 12 }, (_, i) => somaMes(mes, -(12 - i))).filter((m) => m >= abertura);
      const receita = rb[mes] || 0;
      let rbt12: number;
      let regra: string;
      if (mes === abertura) { rbt12 = receita * 12; regra = 'Início de atividade: receita do mês × 12'; }
      else if (anteriores.length < 12) {
        const media = anteriores.reduce((a, m) => a + (todos[m] || 0), 0) / Math.max(1, anteriores.length);
        rbt12 = media * 12; regra = `Início de atividade: média de ${anteriores.length} mês(es) × 12`;
      } else { rbt12 = anteriores.reduce((a, m) => a + (todos[m] || 0), 0); regra = 'Receita dos 12 meses anteriores'; }
      const a = aliquotaEfetiva(rbt12);
      return { mes, receita, rbt12: round(rbt12, 2), regra, faixa: a.faixa, aliquota_nominal: a.nominal, deduzir: a.deduzir, aliquota_efetiva: a.efetiva, das: round(Math.max(0, receita) * a.efetiva, 2) };
    });
  }

  private async receitasSemNota(ate: string): Promise<Record<string, number>> {
    const mapa = await this.mapa();
    const ids = [...mapa.entries()].filter(([, v]) => v.conta === '4.1.02').map(([k]) => k);
    if (!ids.length) return {};
    const cfg = await this.config();
    const ls = await this.db.lancamento.findMany({ where: { categoria_id: { in: ids }, data: { gte: cfg.inicio, lte: ate } }, select: { data: true, valor: true } });
    const out: Record<string, number> = {};
    for (const l of ls) out[l.data.slice(0, 7)] = round((out[l.data.slice(0, 7)] || 0) + l.valor, 2);
    return out;
  }

  /** Todas as partidas desde o início da contabilidade até a data. */
  async partidas(ate: string): Promise<{ partidas: Partida[]; avisos: any }> {
    const cfg = await this.config();
    const { bancoConta, clienteCanal, receitaCanal } = await this.plano();
    const mapa = await this.mapa();
    const P: Partida[] = [];
    const add = (p: Partida) => { if (Math.abs(p.valor) >= 0.005) P.push({ ...p, valor: round(p.valor, 2) }); };
    const ini = cfg.inicio;
    const avisos: any = { sem_categoria: 0, sem_categoria_valor: 0, transferencias_sem_par: 0, cartao_sem_categoria: 0, cartao_sem_categoria_valor: 0, cartao_pagamentos: 0 };
    const pagCartao = await cartoesDoPagamento(this.db);
    // cadastro do imobilizado (bens identificados nos pagamentos e cadastrados à mão)
    await sincronizarImobilizado(this.prisma).catch(() => null);
    const cadastro: any[] = await this.db.ativoImobilizado.findMany({ where: { situacao: { not: 'excluido' } } }).catch(() => []);
    const bens = new Map<string, any>(cadastro.filter((a) => a.origem_id).map((a) => [a.origem_id, a]));
    // notas importadas só com itens de imobilizado: o pagamento ligado a elas quita o fornecedor
    const chavesImob = new Set(cadastro.filter((a) => a.nf_chave).map((a) => a.nf_chave));
    const notasImob = new Set<string>();
    if (chavesImob.size) {
      const comEstoque = new Set((await this.db.movimentacao.findMany({ where: { nota_id: { not: null } }, select: { nota_id: true }, distinct: ['nota_id'] })).map((x: any) => x.nota_id));
      for (const n of await this.db.notaCompra.findMany({ where: { chave_acesso: { in: [...chavesImob] } }, select: { id: true } })) if (!comEstoque.has(n.id)) notasImob.add(n.id);
    }
    // compras de imobilizado no cartão agrupadas por compra (mesma regra do cadastro do imobilizado)
    const catsImob = [...mapa.entries()].filter(([, v]) => RE_IMOBILIZADO.test(v.conta)).map(([k]) => k);
    const linhasImobCartao: any[] = catsImob.length ? await this.db.cartaoLancamento.findMany({ where: { categoria_id: { in: catsImob }, valor: { lt: 0 }, pagamento: false }, orderBy: { data: 'asc' } }).catch(() => []) : [];
    const gruposCartao = agruparCartao(linhasImobCartao);
    const linhasDoBem = new Map<string, any[]>(gruposCartao.grupos.map((g: any) => [g.oid, g.linhas]));

    // 1) saldos de abertura
    for (const b of await this.db.contaBancaria.findMany()) {
      const antes = (await this.db.lancamento.aggregate({ where: { conta_id: b.id, data: { lt: ini } }, _sum: { valor: true } }))._sum.valor || 0;
      const saldo = (b.saldo_inicial || 0) + antes;
      if (saldo >= 0) add({ data: ini, debito: bancoConta.get(b.id)!, credito: '3.2.01', valor: saldo, historico: `Saldo de abertura – ${b.nome}`, origem: 'abertura' });
      else add({ data: ini, debito: '3.2.01', credito: bancoConta.get(b.id)!, valor: -saldo, historico: `Saldo de abertura – ${b.nome}`, origem: 'abertura' });
    }
    const aberturas = await this.db.contabilAbertura.findMany();
    const imobilizados: { conta: string; descricao: string; valor: number; data: string; vida: number }[] = [];
    for (const a of aberturas) {
      if (a.tipo === 'imobilizado') {
        add({ data: ini, debito: a.conta, credito: '3.2.01', valor: a.valor, historico: `Abertura – ${a.descricao}`, origem: 'abertura' });
        imobilizados.push({ conta: a.conta, descricao: a.descricao, valor: a.valor, data: a.data_aquisicao || ini, vida: a.vida_util_anos || VIDA_UTIL[a.conta] || 10 });
      } else {
        const nat = ANALITICAS.find((c) => c.codigo === a.conta)?.natureza || (a.conta.startsWith('1') ? 'D' : 'C');
        let [deb, cred] = nat === 'D' ? [a.conta, '3.2.01'] : ['3.2.01', a.conta];
        if (a.valor < 0) [deb, cred] = [cred, deb];
        add({ data: ini, debito: deb, credito: cred, valor: Math.abs(a.valor), historico: `Abertura – ${a.descricao}`, origem: 'abertura' });
      }
    }
    // depreciação acumulada até o início, dos itens de abertura
    const mesesUso = (desde: string, ate2: string) => Math.max(0, (Number(ate2.slice(0, 4)) - Number(desde.slice(0, 4))) * 12 + Number(ate2.slice(5, 7)) - Number(desde.slice(5, 7)));
    for (const i of imobilizados) {
      const m = Math.min(mesesUso(i.data, ini), i.vida * 12);
      if (m > 0) add({ data: ini, debito: '3.2.01', credito: '1.2.3.91', valor: (i.valor / (i.vida * 12)) * m, historico: `Depreciação acumulada até o início – ${i.descricao}`, origem: 'abertura' });
    }

    // 2) extrato bancário
    const devolucoes = new Set<string>((await this.db.devolucaoReceber.findMany({ where: { lancamento_id: { not: null } }, select: { lancamento_id: true } })).map((d: any) => d.lancamento_id));
    const lancs = await this.db.lancamento.findMany({ where: { data: { gte: ini, lte: ate } }, include: { vinculos: true }, orderBy: [{ data: 'asc' }, { criado_em: 'asc' }] });
    for (const l of lancs) {
      const banco = bancoConta.get(l.conta_id);
      if (!banco) continue;
      let contra: string;
      const m = l.categoria_id ? mapa.get(l.categoria_id) : null;
      if (l.transf_par_id || l.par_transf_id) contra = '1.1.4.02';
      else if (l.vinculos.length && !m && l.vinculos.every((v: any) => notasImob.has(v.nota_id))) contra = '2.1.1.01'; // pagamento de nota de imobilizado
      else if (devolucoes.has(l.id)) contra = '1.1.4.03';
      else if (m) {
        if (m.conta === 'CLIENTES') contra = clienteCanal.get(canalDaCategoria(m.nome) ?? '') || clienteCanal.get('')!;
        else contra = m.conta;
        if (contra === '1.1.4.02' && RE_TRANSF.test(m.nome) && !l.par_transf_id) avisos.transferencias_sem_par++;
        // pagamento de fatura de cartão cujo extrato já foi importado: baixa a dívida do cartão (as despesas vêm do extrato do cartão)
        const pc = l.categoria_id ? pagCartao.get(l.categoria_id) : null;
        if (pc?.primeira_fatura && l.data.slice(0, 7) >= pc.primeira_fatura) { contra = '2.1.3.01'; avisos.cartao_pagamentos++; }
        if (RE_IMOBILIZADO.test(contra) && l.valor < 0) contra = bens.get(`banco|${l.id}`)?.conta || contra; // conta escolhida no cadastro do bem
      } else if (l.vinculos.length) contra = '1.1.3.01';
      else { contra = '1.1.4.99'; avisos.sem_categoria++; avisos.sem_categoria_valor += Math.abs(l.valor); }
      const hist = `${l.descricao}${m ? ` · ${m.nome}` : ''}`;
      if (l.valor >= 0) add({ data: l.data, debito: banco, credito: contra, valor: l.valor, historico: hist, origem: 'banco', ref: l.id });
      else add({ data: l.data, debito: contra, credito: banco, valor: -l.valor, historico: hist, origem: 'banco', ref: l.id });
    }

    // 2b) extrato do cartão de crédito: cada compra é despesa no mês da compra, contra "Cartões de crédito a pagar"
    const nomesCartao = new Map<string, string>((await this.db.cartao.findMany()).map((c: any) => [c.id, c.nome]));
    const vistosCartao = new Set<string>();
    const cartLancs: any[] = await this.db.cartaoLancamento.findMany({ where: { data: { gte: ini, lte: ate }, pagamento: false }, orderBy: [{ data: 'asc' }, { criado_em: 'asc' }] }).catch(() => []);
    for (const l of cartLancs) {
      const m = l.categoria_id ? mapa.get(l.categoria_id) : null;
      let conta = m?.conta || '6.2.10';
      if (conta === 'CLIENTES' || conta === '2.1.3.01' || conta.startsWith('1.1.1')) conta = '6.2.10';
      if (!m) { avisos.cartao_sem_categoria++; avisos.cartao_sem_categoria_valor += Math.abs(l.valor); }
      const hist = `Cartão ${nomesCartao.get(l.cartao_id) || ''}: ${l.descricao}${m ? ` · ${m.nome}` : ''}`;
      if (RE_IMOBILIZADO.test(conta) && l.valor < 0) {
        // compra de imobilizado no cartão: o bem entra pelo valor total na 1ª parcela; as próximas parcelas já estão na dívida do cartão
        const info = gruposCartao.porLinha.get(l.id);
        const bem = info ? bens.get(info.g.oid) : null;
        if (bem && bem.data_aquisicao < ini) continue; // bem comprado antes do início: entra nos saldos de abertura
        if (bem && info.g.n > 1) {
          if (vistosCartao.has(bem.id)) continue;
          vistosCartao.add(bem.id);
          const antes = Math.max(0, info.i - 1) * info.g.parcela;
          add({ data: l.data, debito: bem.conta, credito: '2.1.3.01', valor: bem.valor - antes, historico: `${hist} · bem do imobilizado (parcelas a pagar)`, origem: 'cartao', ref: l.id });
          if (antes > 0) add({ data: l.data, debito: bem.conta, credito: '3.2.01', valor: Math.min(antes, bem.valor), historico: `${hist} · parcelas pagas antes do início da contabilidade`, origem: 'cartao', ref: l.id });
          continue;
        }
        if (bem) conta = bem.conta;
      }
      if (l.valor < 0) add({ data: l.data, debito: conta, credito: '2.1.3.01', valor: -l.valor, historico: hist, origem: 'cartao', ref: l.id });
      else add({ data: l.data, debito: '2.1.3.01', credito: conta, valor: l.valor, historico: hist, origem: 'cartao', ref: l.id });
    }
    avisos.cartao_sem_categoria_valor = round(avisos.cartao_sem_categoria_valor, 2);

    // 3) vendas e devoluções (NF-e, competência) – agrupadas por dia e canal
    const nfs: any[] = await this.db.$queryRawUnsafe(
      `SELECT data_emissao AS data, canal_cnpj AS canal, tipo, COUNT(*) AS n, SUM(valor_total) AS v FROM notas_venda
        WHERE situacao = 'autorizada' AND tipo IN ('venda','devolucao') AND data_emissao >= ? AND data_emissao <= ?
        GROUP BY data_emissao, canal_cnpj, tipo`, ini, ate);
    const faturado: Record<string, Record<string, number>> = {};
    for (const r of nfs) {
      const canal = r.canal || '';
      const cli = clienteCanal.get(canal) || clienteCanal.get('')!;
      const v = Number(r.v);
      const mes = r.data.slice(0, 7);
      faturado[canal] ||= {};
      if (r.tipo === 'venda') {
        add({ data: r.data, debito: cli, credito: receitaCanal.get(canal) || receitaCanal.get('')!, valor: v, historico: `Vendas do dia (${r.n} NF-e)`, origem: 'vendas' });
        faturado[canal][mes] = (faturado[canal][mes] || 0) + v;
      } else {
        add({ data: r.data, debito: '4.2.01', credito: cli, valor: v, historico: `Devoluções de vendas do dia (${r.n} NF-e)`, origem: 'vendas' });
        faturado[canal][mes] = (faturado[canal][mes] || 0) - v;
      }
    }

    // 4) tarifas e comissões dos marketplaces = faturado − repasses (com saldo carregado para o mês seguinte)
    const meses = mesesEntre(ini, ate);
    const repasses: Record<string, Record<string, number>> = {};
    for (const p of P.filter((x) => x.origem === 'banco')) {
      for (const [canal, cli] of clienteCanal) {
        if (p.credito === cli) { repasses[canal] ||= {}; repasses[canal][p.data.slice(0, 7)] = (repasses[canal][p.data.slice(0, 7)] || 0) + p.valor; }
        if (p.debito === cli) { repasses[canal] ||= {}; repasses[canal][p.data.slice(0, 7)] = (repasses[canal][p.data.slice(0, 7)] || 0) - p.valor; }
      }
    }
    const tarifas: any[] = [];
    for (const canal of Object.keys(repasses)) {
      if (!canal) continue; // vendas diretas não têm tarifa de marketplace
      let carrega = 0;
      for (const mes of meses) {
        const fat = faturado[canal]?.[mes] || 0;
        const rep = repasses[canal]?.[mes] || 0;
        const saldo = carrega + fat - rep;
        const tarifa = Math.max(0, saldo);
        carrega = Math.min(0, saldo);
        tarifas.push({ canal, mes, faturado: round(fat, 2), repasses: round(rep, 2), tarifa: round(tarifa, 2), percentual: fat ? round((tarifa / fat) * 100, 1) : null });
        if (fimDoMes(mes) <= ate) add({ data: fimDoMes(mes), debito: '6.1.01', credito: clienteCanal.get(canal)!, valor: tarifa, historico: `Comissões e tarifas ${NOMES_CANAL[canal] || canal} (faturado − repasses)`, origem: 'tarifas' });
      }
    }

    // 5) Simples Nacional (DAS) por competência
    const das = await this.simples(ate);
    for (const d of das) if (fimDoMes(d.mes) <= ate) add({ data: fimDoMes(d.mes), debito: '4.2.02', credito: '2.1.2.01', valor: d.das, historico: `DAS ${d.mes.split('-').reverse().join('/')} – Anexo II, alíquota efetiva ${(d.aliquota_efetiva * 100).toFixed(2).replace('.', ',')}%`, origem: 'simples' });

    // 6) estoque: CMV (insumos), devoluções, perdas, ajustes, devoluções a fornecedor, estoque inicial do sistema
    const est: any[] = await this.db.$queryRawUnsafe(
      `SELECT data, tipo, motivo, SUM(CASE WHEN quantidade < 0 THEN custo_total ELSE 0 END) AS saida, SUM(CASE WHEN quantidade > 0 THEN custo_total ELSE 0 END) AS entrada
         FROM movimentacoes WHERE insumo_id IS NOT NULL AND componente IS NULL AND data >= ? AND data <= ?
        GROUP BY data, tipo, motivo`, ini, ate);
    for (const r of est) {
      const s = Number(r.saida) || 0;
      const e = Number(r.entrada) || 0;
      if (r.motivo === 'venda') add({ data: r.data, debito: '5.1.01', credito: '1.1.3.01', valor: s, historico: 'Insumos consumidos nas vendas (CMV)', origem: 'estoque' });
      else if (r.motivo === 'devolucao_venda') add({ data: r.data, debito: '1.1.3.01', credito: '5.1.01', valor: e, historico: 'Insumos que voltaram em devoluções de venda', origem: 'estoque' });
      else if (r.motivo === 'perda') add({ data: r.data, debito: '8.2.01', credito: '1.1.3.01', valor: s, historico: 'Perdas de estoque', origem: 'estoque' });
      else if (r.motivo === 'devolucao_fornecedor') add({ data: r.data, debito: '1.1.4.03', credito: '1.1.3.01', valor: s, historico: 'Devolução de insumos ao fornecedor', origem: 'estoque' });
      else if (r.motivo === 'ajuste') {
        add({ data: r.data, debito: '8.2.01', credito: '1.1.3.01', valor: s, historico: 'Ajuste de inventário (saída)', origem: 'estoque' });
        add({ data: r.data, debito: '1.1.3.01', credito: '8.1.01', valor: e, historico: 'Ajuste de inventário (entrada)', origem: 'estoque' });
      } else if (r.motivo === 'estoque_inicial') add({ data: r.data, debito: '1.1.3.01', credito: '3.2.01', valor: e, historico: 'Estoque inicial lançado no sistema', origem: 'estoque' });
    }

    // 7) imobilizado do cadastro: bens lançados à mão (aquisição) e baixas
    const diaAntes = (d: string) => new Date(Date.parse(`${d}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
    // bens do extrato/cartão comprados antes do início da contabilidade: entram como saldo de abertura
    for (const a of cadastro) {
      if (a.origem === 'manual' || a.origem === 'nf' || a.data_aquisicao >= ini) continue;
      let aPagar = 0;
      if (a.origem === 'cartao') {
        aPagar = (linhasDoBem.get(a.origem_id) || []).filter((x) => x.fatura >= ini.slice(0, 7)).reduce((t, x) => t - x.valor, 0);
      }
      aPagar = Math.min(aPagar, a.valor);
      add({ data: ini, debito: a.conta, credito: '2.1.3.01', valor: aPagar, historico: `Abertura – ${a.descricao} (parcelas do cartão ainda a pagar)`, origem: 'abertura' });
      add({ data: ini, debito: a.conta, credito: '3.2.01', valor: a.valor - aPagar, historico: `Abertura – ${a.descricao}`, origem: 'abertura' });
      const antes = calcularDepreciacao(a, diaAntes(ini));
      add({ data: ini, debito: '3.2.01', credito: '1.2.3.91', valor: antes.acumulada, historico: `Depreciação acumulada até o início – ${a.descricao}`, origem: 'abertura' });
    }
    for (const a of cadastro) {
      if (a.origem !== 'manual' && a.origem !== 'nf') continue;
      if (a.contrapartida === 'abertura' || a.data_aquisicao < ini) {
        add({ data: ini, debito: a.conta, credito: '3.2.01', valor: a.valor, historico: `Abertura – ${a.descricao}`, origem: 'abertura' });
        const antes = calcularDepreciacao(a, diaAntes(ini));
        add({ data: ini, debito: '3.2.01', credito: '1.2.3.91', valor: antes.acumulada, historico: `Depreciação acumulada até o início – ${a.descricao}`, origem: 'abertura' });
      } else if (a.data_aquisicao <= ate) {
        add({ data: a.data_aquisicao, debito: a.conta, credito: a.contrapartida === 'fornecedor' ? '2.1.1.01' : '2.1.3.02', valor: a.valor, historico: `Aquisição de imobilizado – ${a.descricao}`, origem: 'imobilizado' });
      }
    }
    for (const a of cadastro) {
      if (a.situacao !== 'baixado' || !a.data_baixa || a.data_baixa > ate || a.data_baixa < ini) continue;
      const d = calcularDepreciacao(a, fimDoMes(a.data_baixa.slice(0, 7)));
      add({ data: a.data_baixa, debito: '1.2.3.91', credito: a.conta, valor: d.acumulada, historico: `Baixa – ${a.descricao} (depreciação acumulada)`, origem: 'imobilizado' });
      add({ data: a.data_baixa, debito: '8.2.02', credito: a.conta, valor: a.valor - d.acumulada, historico: `Baixa – ${a.descricao} (${a.motivo_baixa || 'baixa'}; valor contábil)`, origem: 'imobilizado' });
    }

    // 8) depreciação linear mensal (CPC 27), a partir do mês seguinte à aquisição, até a baixa
    const depreciaveis = [
      ...imobilizados.map((i) => ({ valor: i.valor, valor_residual: 0, vida_util_anos: i.vida, data_aquisicao: i.data, data_baixa: null })),
      ...cadastro.filter((a) => a.data_aquisicao <= ate),
    ];
    for (const mes of meses) {
      const dia = fimDoMes(mes);
      if (dia > ate) break;
      const anterior = fimDoMes(somaMes(mes, -1));
      let total = 0;
      for (const a of depreciaveis) total += calcularDepreciacao(a, dia).acumulada - calcularDepreciacao(a, anterior).acumulada;
      add({ data: dia, debito: '6.4.01', credito: '1.2.3.91', valor: total, historico: 'Depreciação do mês (linear, CPC 27)', origem: 'depreciacao' });
    }

    avisos.sem_categoria_valor = round(avisos.sem_categoria_valor, 2);
    return { partidas: P.sort((a, b) => a.data.localeCompare(b.data)), avisos: { ...avisos, tarifas, das } };
  }
}
