import { Injectable } from '@nestjs/common';
import { recalcularPepsSeguro } from '../estoque/custo-peps';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { agora, difDias, ehDuplicado, erro, hoje, isoData, novoId, parseData, round, soma, somarDias, TOL } from '../common/util';
import { chaveExata, hashes, normalizar, RE_APLICACAO, sinal, tipoConta } from './texto';
import { saldoAposPorConta } from './saldo-apos';
import { atualizarPar, desligarTransferencia, mensagemTransf, outraConta, RE_TRANSF, sincronizarTransferencia } from './transferencias';

export const BANCOS = ['Itaú', 'Bradesco', 'Banco do Brasil', 'Nubank', 'Santander', 'Caixa', 'Inter', 'Outro'];
const DIAS_MANUAL = 3;
const DIAS_DEVOLUCAO = 10;

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaService;

/** Formato de lançamento que o front usa (vínculos e transferência como no sistema antigo). */
export function serLanc(l: any) {
  if (!l) return l;
  const { hash, transf_par_id, transf_conta_id, transf_espelho, vinculos, ...resto } = l;
  return {
    ...resto,
    vinculos: (vinculos || []).map((v: any) => ({ nota_id: v.nota_id, valor: v.valor })),
    transferencia: transf_par_id ? { par_id: transf_par_id, conta_id: transf_conta_id, espelho: !!transf_espelho } : null,
  };
}

export function filtroLanc(contaId?: string, inicio?: string, fim?: string): any {
  const f: any = {};
  if (contaId) f.conta_id = contaId;
  if (inicio || fim) {
    f.data = {};
    if (inicio) f.data.gte = inicio;
    if (fim) f.data.lte = fim;
  }
  return f;
}

const brl2 = (v: number) => v.toFixed(2);

@Injectable()
export class FinanceiroService {
  constructor(private readonly db: PrismaService) {}

  // ---------- auxiliares ----------
  async saldos(): Promise<Record<string, number>> {
    const rows = await this.db.lancamento.groupBy({ by: ['conta_id'], _sum: { valor: true } });
    return Object.fromEntries(rows.map((x) => [x.conta_id, x._sum.valor || 0]));
  }

  async pagosPorNota(excluirLanc?: string): Promise<Record<string, number>> {
    const rows = await this.db.lancamentoVinculo.groupBy({
      by: ['nota_id'], _sum: { valor: true }, where: excluirLanc ? { lancamento_id: { not: excluirLanc } } : {},
    });
    return Object.fromEntries(rows.map((x) => [x.nota_id, x._sum.valor || 0]));
  }

  async contasComSaldo() {
    const contas = await this.db.contaBancaria.findMany({ orderBy: { nome: 'asc' } });
    const s = await this.saldos();
    return contas.map((c) => ({ ...c, saldo: c.saldo_inicial + (s[c.id] || 0), tipo: tipoConta(c) }));
  }

  async notasComPagamento() {
    const notas = await this.db.notaCompra.findMany({ orderBy: { data_emissao: 'desc' } });
    const pagos = await this.pagosPorNota();
    return notas.map((n) => {
      const valor_pago = pagos[n.id] || 0;
      const resto = Math.max(n.valor_total - valor_pago, 0);
      const quitada = !!(n as any).quitada_em;
      return { ...n, valor_pago, em_aberto: quitada ? 0 : resto, quitada, diferenca_quitada: quitada ? round(resto, 2) : 0 };
    });
  }

  // ---------- contas ----------
  async criarConta(b: any) {
    const doc = { id: novoId(), nome: b.nome.trim(), banco: b.banco, saldo_inicial: b.saldo_inicial, tipo: b.tipo };
    await this.db.contaBancaria.create({ data: doc });
    return doc;
  }

  async editarConta(id: string, b: any) {
    const r = await this.db.contaBancaria.updateMany({ where: { id }, data: { nome: b.nome.trim(), banco: b.banco, saldo_inicial: b.saldo_inicial, tipo: b.tipo } });
    if (r.count === 0) throw erro(404, 'Conta não encontrada');
    return { id };
  }

  // ---------- categorias ----------
  async garantirCategorias() {
    if (!(await this.db.categoria.findFirst({ where: { sistema: 'frete_compra' } }))) {
      await this.db.categoria.upsert({
        where: { id: 'frete-sobre-compras' }, update: {},
        create: { id: 'frete-sobre-compras', nome: 'Frete sobre compras (custo de aquisição)', sistema: 'frete_compra' },
      });
    }
    if (!(await this.db.categoria.findFirst({ where: { sistema: 'corte_isopor' } }))) {
      await this.db.categoria.upsert({
        where: { id: 'mao-de-obra-corte-isopor' }, update: {},
        create: { id: 'mao-de-obra-corte-isopor', nome: 'Mão de obra - corte de isopor', sistema: 'corte_isopor' },
      });
    }
    if (await this.db.categoria.findFirst({ where: { sistema: 'mao_de_obra' } })) return;
    const livres = await this.db.categoria.findMany({ where: { sistema: null } });
    const existente = livres.find((c) => /^m[aã]o[ -]de[ -]obra/i.test(c.nome));
    if (existente) {
      await this.db.categoria.update({ where: { id: existente.id }, data: { sistema: 'mao_de_obra' } });
    } else {
      await this.db.categoria.upsert({
        where: { id: 'mao-de-obra-montagem' }, update: {},
        create: { id: 'mao-de-obra-montagem', nome: 'Mão de obra – montagem', sistema: 'mao_de_obra' },
      });
    }
  }

  async listarCategorias() {
    await this.garantirCategorias();
    const cats = await this.db.categoria.findMany({ orderBy: { nome: 'asc' } });
    const usos = await this.db.lancamento.groupBy({ by: ['categoria_id'], _count: { _all: true } });
    const u = Object.fromEntries(usos.map((x) => [x.categoria_id, x._count._all]));
    return cats.map((c) => ({ ...c, usos: u[c.id] || 0 }));
  }

  async criarCategoria(nomeIn: string) {
    const nome = nomeIn.trim();
    const todas = await this.db.categoria.findMany({ select: { nome: true } });
    if (todas.some((c) => c.nome.toLowerCase() === nome.toLowerCase())) throw erro(400, 'Já existe uma categoria com esse nome');
    const doc = { id: novoId(), nome };
    await this.db.categoria.create({ data: doc });
    return doc;
  }

  async editarCategoria(id: string, nome: string) {
    const r = await this.db.categoria.updateMany({ where: { id }, data: { nome: nome.trim() } });
    if (r.count === 0) throw erro(404, 'Categoria não encontrada');
    return { id };
  }

  async excluirCategoria(id: string) {
    const c = await this.db.categoria.findUnique({ where: { id } });
    if (c && c.sistema) throw erro(400, 'A categoria de mão de obra é usada no CMV e não pode ser excluída (pode ser renomeada)');
    if (await this.db.lancamento.count({ where: { categoria_id: id } })) {
      throw erro(400, 'Categoria em uso em lançamentos; remova-a dos lançamentos antes de excluir');
    }
    await this.db.regraExata.deleteMany({ where: { categoria_id: id } });
    await this.db.categoria.deleteMany({ where: { id } });
    return { ok: true };
  }

  // ---------- extrato ----------
  private async validarConta(contaId: string) {
    if (!(await this.db.contaBancaria.findUnique({ where: { id: contaId } }))) throw erro(400, 'Selecione uma conta bancária válida');
  }

  private async regras(contaId: string): Promise<Map<string, string>> {
    const rs = await this.db.regraExata.findMany({ where: { conta_id: contaId } });
    return new Map(rs.map((x) => [`${x.sinal}|${x.chave_exata}`, x.categoria_id]));
  }

  private async existentes(contaId: string, hs: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (let i = 0; i < hs.length; i += 1000) {
      const parte = hs.slice(i, i + 1000);
      const r = await this.db.lancamento.findMany({ where: { conta_id: contaId, hash: { in: parte } }, select: { hash: true } });
      r.forEach((x) => out.add(x.hash));
    }
    return out;
  }

  private async sugestoesManuais(contaId: string, linhas: any[], duplicadas: boolean[]) {
    const datas = linhas.map((l) => l.data).sort();
    const manuais = await this.db.lancamento.findMany({
      where: {
        conta_id: contaId, manual: true,
        data: { gte: isoData(somarDias(parseData(datas[0]), -DIAS_MANUAL)), lte: isoData(somarDias(parseData(datas[datas.length - 1]), DIAS_MANUAL)) },
      },
      select: { id: true, data: true, descricao: true, valor: true },
    });
    const out: Record<number, any[]> = {};
    linhas.forEach((ln, i) => {
      if (duplicadas[i]) return;
      const ref = parseData(ln.data);
      const cands = manuais.filter((m) => Math.abs(m.valor - round(ln.valor, 2)) < TOL && Math.abs(difDias(parseData(m.data), ref)) <= DIAS_MANUAL);
      if (cands.length) out[i] = cands.sort((a, b) => Math.abs(difDias(parseData(a.data), ref)) - Math.abs(difDias(parseData(b.data), ref)));
    });
    return out;
  }

  async verificarExtrato(b: any) {
    await this.validarConta(b.conta_id);
    const hs = hashes(b.linhas);
    const ex = await this.existentes(b.conta_id, hs);
    const rg = await this.regras(b.conta_id);
    const dups = hs.map((h) => ex.has(h));
    const sug = await this.sugestoesManuais(b.conta_id, b.linhas, dups);
    return b.linhas.map((ln: any, i: number) => ({
      duplicada: dups[i],
      categoria_id: rg.get(`${sinal(ln.valor)}|${chaveExata(ln.descricao)}`) ?? null,
      manuais: sug[i] || [],
    }));
  }

  async importarExtrato(b: any) {
    await this.validarConta(b.conta_id);
    const hs = hashes(b.linhas);
    const ex = await this.existentes(b.conta_id, hs);
    const rg = await this.regras(b.conta_id);
    const criado = agora();
    const importacaoId = novoId();
    const docs: any[] = [];
    let mesclados = 0;
    for (let i = 0; i < b.linhas.length; i++) {
      const ln = b.linhas[i];
      const h = hs[i];
      if (ex.has(h)) continue;
      const exata = chaveExata(ln.descricao);
      const mid = b.mesclar?.[String(i)];
      if (mid) {
        const v = round(ln.valor, 2);
        const r = await this.db.lancamento.updateMany({
          where: { id: mid, conta_id: b.conta_id, manual: true, valor: { gt: v - TOL, lt: v + TOL } },
          data: {
            data: ln.data, descricao: ln.descricao.trim(), documento: (ln.documento || '').trim(), hash: h,
            chave: normalizar(ln.descricao), chave_exata: exata, manual: false, mesclado_manual: true, importacao_mesclada: importacaoId,
          },
        });
        if (r.count) {
          mesclados++;
          continue;
        }
      }
      const cat = rg.get(`${sinal(ln.valor)}|${exata}`) ?? null;
      docs.push({
        id: novoId(), conta_id: b.conta_id, data: ln.data, descricao: ln.descricao.trim(), documento: (ln.documento || '').trim(),
        valor: round(ln.valor, 2), hash: h, chave: normalizar(ln.descricao), chave_exata: exata, categoria_id: cat,
        categoria_auto: !!cat, observacao: '', importacao_id: importacaoId, criado_em: criado,
      });
    }
    let inseridos = 0;
    for (let i = 0; i < docs.length; i += 500) {
      const r = await this.db.lancamento.createMany({ data: docs.slice(i, i + 500), skipDuplicates: true });
      inseridos += r.count;
    }
    // transferências entre contas já classificadas automaticamente: liga ao lançamento da outra conta (ou cria)
    const catsTransf = new Set((await this.db.categoria.findMany()).filter((c) => RE_TRANSF.test(c.nome)).map((c) => c.id));
    for (const d of docs.filter((x) => x.categoria_id && catsTransf.has(x.categoria_id))) {
      await sincronizarTransferencia(this.db, d.id).catch(() => null);
    }
    return { importados: inseridos, mesclados, duplicados: b.linhas.length - inseridos - mesclados };
  }

  // ---------- lançamentos manuais ----------
  private async dadosManual(b: any) {
    await this.validarConta(b.conta_id);
    if (!(await this.db.categoria.findUnique({ where: { id: b.categoria_id } }))) throw erro(400, 'Categoria não encontrada');
    const desc = b.descricao.trim();
    if (!desc) throw erro(400, 'Informe a descrição');
    const valor = round(b.valor, 2) * (b.tipo === 'saida' ? -1 : 1);
    return {
      conta_id: b.conta_id, data: b.data, descricao: desc, valor, chave: normalizar(desc), chave_exata: chaveExata(desc),
      categoria_id: b.categoria_id, categoria_auto: false, observacao: (b.observacao || '').trim(),
    };
  }

  async criarManual(b: any) {
    const id = novoId();
    await this.db.lancamento.create({
      data: { id, ...(await this.dadosManual(b)), documento: '', hash: `manual|${id}`, importacao_id: null, manual: true, criado_em: agora() },
    });
    const t = await sincronizarTransferencia(this.db, id);
    return { id, transferencia: mensagemTransf(t) };
  }

  async editarManual(id: string, b: any) {
    const lanc = await this.db.lancamento.findUnique({ where: { id }, include: { vinculos: true } });
    if (!lanc || !lanc.manual) throw erro(404, 'Lançamento manual não encontrado');
    const novo = await this.dadosManual(b);
    const temFrete = !!(await this.db.freteVinculo.findUnique({ where: { lancamento_id: id } }));
    const ligado = lanc.vinculos.length || lanc.transf_par_id || temFrete ||
      (await this.db.devolucaoReceber.findUnique({ where: { lancamento_id: id } })) ||
      (await this.db.contaPagar.findUnique({ where: { lancamento_id: id } }));
    const mudouValor = Math.abs(novo.valor - lanc.valor) >= TOL || novo.conta_id !== lanc.conta_id;
    if (ligado && mudouValor) {
      throw erro(400, 'Este lançamento está ligado a notas, frete, devolução, aplicação ou conta a pagar; desfaça o vínculo antes de mudar tipo, valor ou conta');
    }
    if (novo.categoria_id !== lanc.categoria_id && (lanc.transf_par_id || temFrete)) {
      throw erro(400, 'Este lançamento tem frete ou aplicação vinculada; desfaça antes de trocar a categoria');
    }
    await this.db.lancamento.update({ where: { id }, data: novo });
    return { ok: true, transferencia: await this.aposMudarCategoria(lanc, novo.categoria_id, true) };
  }

  /** Depois de trocar categoria/valor: liga, cria, atualiza ou desfaz o lançamento da outra conta. */
  private async aposMudarCategoria(antes: any, categoriaId: string | null, podeTerMudadoValor = false): Promise<string | null> {
    const cat = categoriaId ? await this.db.categoria.findUnique({ where: { id: categoriaId } }) : null;
    const ehTransf = !!cat && RE_TRANSF.test(cat.nome);
    if (antes.par_transf_id && (!ehTransf || categoriaId !== antes.categoria_id)) {
      await desligarTransferencia(this.db, antes);
      if (!ehTransf) return 'O lançamento da outra conta foi desfeito.';
    } else if (antes.par_transf_id && podeTerMudadoValor) {
      await atualizarPar(this.db, await this.db.lancamento.findUnique({ where: { id: antes.id } }));
      return null;
    }
    if (!ehTransf) return null;
    return mensagemTransf(await sincronizarTransferencia(this.db, antes.id));
  }

  /** Confere as transferências do período: quais já estão nas duas contas, quais serão ligadas e quais serão criadas. */
  async revisarTransferencias(inicio?: string, fim?: string, aplicar = false) {
    const cats = (await this.db.categoria.findMany()).filter((c) => RE_TRANSF.test(c.nome));
    const catNome = new Map(cats.map((c) => [c.id, c.nome]));
    const where: any = { categoria_id: { in: cats.map((c) => c.id) }, transf_par_id: null, ...(inicio || fim ? { data: { ...(inicio ? { gte: inicio } : {}), ...(fim ? { lte: fim } : {}) } } : {}) };
    const todos: any[] = await this.db.lancamento.findMany({ where, orderBy: [{ data: 'asc' }, { criado_em: 'asc' }] });
    const contas = await this.db.contaBancaria.findMany();
    const nomeConta = new Map(contas.map((c) => [c.id, c.nome]));
    const ligados = todos.filter((l) => l.par_transf_id).length;
    const pendentes = todos.filter((l) => !l.par_transf_id);
    if (aplicar) {
      const r = { criados: 0, ligados: 0, sem_conta: 0 };
      const feitos = new Set<string>();
      for (const l of pendentes) {
        if (feitos.has(l.id)) continue;
        const t = await sincronizarTransferencia(this.db, l.id);
        if (t.status === 'criado') r.criados++;
        else if (t.status === 'ligado') { r.ligados++; feitos.add(t.par_id); }
        else if (t.status === 'sem_conta') r.sem_conta++;
      }
      return r;
    }
    const usados = new Set<string>();
    const itens: any[] = [];
    for (const l of pendentes) {
      if (usados.has(l.id)) continue;
      const o = outraConta(catNome.get(l.categoria_id!) || '', l, contas);
      const base = { id: l.id, data: l.data, conta: nomeConta.get(l.conta_id), descricao: l.descricao, valor: l.valor, categoria: catNome.get(l.categoria_id!) };
      if (!o.conta) { itens.push({ ...base, acao: 'sem_conta', motivo: o.motivo }); continue; }
      const cand = (await this.db.lancamento.findMany({
        where: { conta_id: o.conta.id, par_transf_id: null, transf_par_id: null, valor: { gt: -l.valor - TOL, lt: -l.valor + TOL }, vinculos: { none: {} } } as any,
      }) as any[]).filter((c) => !usados.has(c.id) && Math.abs(difDias(parseData(c.data), parseData(l.data))) <= 3)
        .filter((c) => !c.categoria_id || c.categoria_id === l.categoria_id || RE_TRANSF.test(catNome.get(c.categoria_id) || ''))
        .sort((x, y) => Math.abs(difDias(parseData(x.data), parseData(l.data))) - Math.abs(difDias(parseData(y.data), parseData(l.data))))[0];
      if (cand) {
        usados.add(cand.id);
        itens.push({ ...base, acao: 'ligar', outra_conta: o.conta.nome, existente: { data: cand.data, descricao: cand.descricao } });
      } else itens.push({ ...base, acao: 'criar', outra_conta: o.conta.nome });
    }
    return {
      ja_nas_duas_contas: ligados,
      ligar: itens.filter((i) => i.acao === 'ligar').length,
      criar: itens.filter((i) => i.acao === 'criar').length,
      sem_conta: itens.filter((i) => i.acao === 'sem_conta').length,
      itens,
    };
  }

  /** Para a tela de novo lançamento: em qual conta a transferência vai aparecer também. */
  async destinoTransferencia(categoriaId: string, contaId: string, tipo: string) {
    const cat = await this.db.categoria.findUnique({ where: { id: categoriaId } });
    if (!cat || !RE_TRANSF.test(cat.nome)) return { transferencia: false };
    const r = outraConta(cat.nome, { conta_id: contaId, valor: tipo === 'saida' ? -1 : 1 }, await this.db.contaBancaria.findMany());
    return { transferencia: true, conta: r.conta ? { id: r.conta.id, nome: r.conta.nome } : null, motivo: r.motivo || null };
  }

  // ---------- lançamentos ----------
  async saldoPeriodo(contaId?: string, inicio?: string, fim?: string) {
    const contas = await this.db.contaBancaria.findMany(contaId ? { where: { id: contaId } } : undefined);
    const ids = contas.map((c) => c.id);
    const inicial = soma(contas.map((c) => c.saldo_inicial || 0));
    const where: any = { conta_id: { in: ids } };
    const antes = inicio ? (await this.db.lancamento.aggregate({ where: { ...where, data: { lt: inicio } }, _sum: { valor: true } }))._sum.valor || 0 : 0;
    const periodo: any = { ...where, ...(inicio || fim ? { data: { ...(inicio ? { gte: inicio } : {}), ...(fim ? { lte: fim } : {}) } } : {}) };
    const itens = await this.db.lancamento.findMany({ where: periodo, select: { id: true, data: true, valor: true }, orderBy: [{ data: 'asc' }, { criado_em: 'asc' }, { id: 'asc' }] });
    const total = (await this.db.lancamento.aggregate({ where, _sum: { valor: true } }))._sum.valor || 0;
    let saldo = inicial + antes;
    const saldoAnterior = saldo;
    const apos: Record<string, number> = {};
    const dia: Record<string, number> = {};
    let entradas = 0;
    let saidas = 0;
    for (const l of itens) {
      saldo += l.valor;
      apos[l.id] = round(saldo, 2);
      dia[l.data] = apos[l.id]; // o último do dia fica: saldo no fim do dia
      if (l.valor > 0) entradas += l.valor; else saidas -= l.valor;
    }
    return {
      contas: contas.length,
      saldo_anterior: round(saldoAnterior, 2),
      entradas: round(entradas, 2),
      saidas: round(saidas, 2),
      saldo_final: round(saldo, 2),
      saldo_atual: round(inicial + total, 2),
      lancamentos: itens.length,
      saldo_apos: apos,
      saldo_dia: dia,
    };
  }

  async listarLancamentos(q: any) {
    const f: any = filtroLanc(q.conta_id, q.inicio, q.fim);
    const tipo = q.tipo;
    if (tipo === 'entrada') f.valor = { gt: 0 };
    else if (tipo === 'saida') f.valor = { lt: 0 };
    let filtrarAplic = false;
    const s = q.situacao;
    if (s === 'sem_identificacao') {
      Object.assign(f, { categoria_id: null, vinculos: { none: {} }, transf_par_id: null });
      if (!tipo) f.valor = { lt: 0 };
    } else if (s === 'com_nota') {
      f.vinculos = { some: {} };
    } else if (s === 'com_categoria') {
      f.categoria_id = { not: null };
    } else if (s === 'sem_categoria') {
      Object.assign(f, { categoria_id: null, transf_par_id: null });
    } else if (s === 'aplicacao') {
      f.transf_par_id = { not: null };
    } else if (s === 'aplicacao_sugerida') {
      const correntes = (await this.db.contaBancaria.findMany()).filter((c) => tipoConta(c) === 'corrente').map((c) => c.id);
      f.conta_id = f.conta_id ? (correntes.includes(f.conta_id) ? f.conta_id : '__nenhuma__') : { in: correntes };
      Object.assign(f, { categoria_id: null, vinculos: { none: {} }, transf_par_id: null });
      filtrarAplic = true;
    }
    // categoria: vem pela URL (Dashboard, Visão geral e Conferência contábil abrem a lista já filtrada)
    if (q.categoria_id && !['sem_identificacao', 'sem_categoria', 'aplicacao_sugerida', 'aplicacao'].includes(s)) f.categoria_id = q.categoria_id;
    if (q.busca) f.descricao = { contains: q.busca };
    // valor: procura o número digitado tanto em entradas quanto em saídas
    const alvo = q.valor ? Math.abs(Number(String(q.valor).replace(',', '.'))) : NaN;
    if (alvo > 0) {
      const perto = (v: number) => ({ valor: { gte: round(v - 0.005, 3), lte: round(v + 0.005, 3) } });
      f.AND = [...(f.AND || []), { OR: [perto(alvo), perto(-alvo)] }];
    }
    let itens = await this.db.lancamento.findMany({ where: f, include: { vinculos: true }, orderBy: [{ data: 'asc' }, { criado_em: 'asc' }, { id: 'asc' }], take: 20000 });
    if (filtrarAplic) itens = itens.filter((i) => RE_APLICACAO.test(i.chave || ''));
    const contas = Object.fromEntries((await this.db.contaBancaria.findMany()).map((c) => [c.id, c]));
    const catsDoc = Object.fromEntries((await this.db.categoria.findMany()).map((c) => [c.id, c]));
    const ids = itens.map((i) => i.id);
    const fretes = Object.fromEntries((ids.length ? await this.db.freteVinculo.findMany({ where: { lancamento_id: { in: ids } } }) : []).map((x) => [x.lancamento_id, x]));
    const notaIds = [...new Set(itens.flatMap((i) => i.vinculos.map((v) => v.nota_id)))];
    const notas = Object.fromEntries((notaIds.length ? await this.db.notaCompra.findMany({ where: { id: { in: notaIds } } }) : []).map((n) => [n.id, n]));
    const out: any[] = itens.map((raw) => {
      const i: any = serLanc(raw);
      const c: any = contas[i.conta_id] || {};
      i.conta_nome = c.nome || '';
      i.banco = c.banco || '';
      i.conta_tipo = c.id ? tipoConta(c) : 'corrente';
      i.categoria_nome = catsDoc[i.categoria_id]?.nome ?? null;
      i.categoria_sistema = catsDoc[i.categoria_id]?.sistema ?? null;
      i.frete = fretes[i.id] || null;
      if (i.transferencia) i.transferencia.conta_nome = contas[i.transferencia.conta_id]?.nome || '';
      i.sugestao_aplicacao = !i.transferencia && !i.categoria_id && !i.vinculos.length && i.conta_tipo === 'corrente' && RE_APLICACAO.test(i.chave || '');
      for (const v of i.vinculos) {
        const n: any = notas[v.nota_id] || {};
        v.numero = n.numero || '';
        v.fornecedor = n.fornecedor || '';
      }
      return i;
    });
    const parIds = out.map((i) => i.par_transf_id).filter(Boolean);
    if (parIds.length) {
      const pares = new Map<string, any>((await this.db.lancamento.findMany({ where: { id: { in: parIds } }, select: { id: true, conta_id: true, data: true, manual: true, hash: true } })).map((p) => [p.id, p]));
      for (const i of out) {
        const p = i.par_transf_id ? pares.get(i.par_transf_id) : null;
        i.par_transf = p ? { conta_nome: contas[p.conta_id]?.nome || '', data: p.data, automatico: p.manual && String(p.hash).startsWith('transfpar|') } : null;
      }
    }
    await this.marcarDevolucoes(out);
    await this.marcarDocsFiscais(out);
    await this.marcarSugestoes(out);
    const lotes = [...new Set(out.map((i) => i.importacao_id).filter(Boolean))];
    const tam: Record<string, number> = {};
    if (lotes.length) {
      const g = await this.db.lancamento.groupBy({ by: ['importacao_id'], _count: { _all: true }, where: { importacao_id: { in: lotes } } });
      g.forEach((x) => (tam[x.importacao_id] = x._count._all));
    }
    const qtd = await this.contarAnexos(out.map((i) => i.id));
    // saldo real da conta após cada lançamento (como no extrato do banco), independente dos filtros da lista
    const apos = await saldoAposPorConta(this.db, out);
    for (const i of out) {
      i.importacao_qtd = tam[i.importacao_id] || 1;
      i.anexos_qtd = qtd[i.id] || 0;
      i.saldo_apos = apos[i.id] ?? null;
    }
    return out;
  }

  async editarLancamento(id: string, b: any) {
    const lanc = await this.db.lancamento.findUnique({ where: { id } });
    if (!lanc) throw erro(404, 'Lançamento não encontrado');
    const mudancas: any = {};
    let iguais: any[] = [];
    if ('observacao' in b) mudancas.observacao = (b.observacao || '').trim();
    if ('categoria_id' in b) {
      const cat = b.categoria_id || null;
      if (cat && lanc.transf_par_id) throw erro(400, 'Este lançamento está marcado como aplicação/resgate; desfaça antes de escolher uma categoria');
      if (cat && !(await this.db.categoria.findUnique({ where: { id: cat } }))) throw erro(400, 'Categoria não encontrada');
      if (await this.db.freteVinculo.findUnique({ where: { lancamento_id: id } })) {
        const c = cat ? await this.db.categoria.findUnique({ where: { id: cat } }) : null;
        if (!c || c.sistema !== 'frete_compra') throw erro(400, 'Este lançamento tem frete vinculado a notas; desvincule o frete antes de trocar a categoria');
      }
      mudancas.categoria_id = cat;
      mudancas.categoria_auto = false;
      const exata = lanc.chave_exata || chaveExata(lanc.descricao);
      if (cat && exata) {
        iguais = await this.db.lancamento.findMany({
          where: {
            conta_id: lanc.conta_id, chave_exata: exata, valor: lanc.valor > 0 ? { gt: 0 } : { lt: 0 },
            categoria_id: null, transf_par_id: null, vinculos: { none: {} }, id: { not: id },
          },
          select: { id: true, data: true, descricao: true, documento: true, valor: true },
          orderBy: { data: 'desc' }, take: 500,
        });
      }
    }
    if (Object.keys(mudancas).length) await this.db.lancamento.update({ where: { id }, data: mudancas });
    const transferencia = 'categoria_id' in mudancas ? await this.aposMudarCategoria(lanc, mudancas.categoria_id) : null;
    return { id, iguais, transferencia };
  }

  async lembrarCategoria(id: string) {
    const lanc = await this.db.lancamento.findUnique({ where: { id } });
    if (!lanc || !lanc.categoria_id) throw erro(400, 'Escolha a categoria do lançamento antes');
    const chave = { conta_id: lanc.conta_id, sinal: sinal(lanc.valor), chave_exata: lanc.chave_exata || chaveExata(lanc.descricao) };
    await this.db.regraExata.upsert({
      where: { conta_id_sinal_chave_exata: chave }, create: { ...chave, categoria_id: lanc.categoria_id }, update: { categoria_id: lanc.categoria_id },
    });
    return { ok: true };
  }

  async categoriaEmLote(b: any) {
    if (!(await this.db.categoria.findUnique({ where: { id: b.categoria_id } }))) throw erro(400, 'Categoria não encontrada');
    if (b.sobrescrever) {
      // um a um, com as mesmas travas da troca individual (frete, aplicação, transferência entre contas)
      let aplicados = 0;
      let transferencias = 0;
      const recusados: string[] = [];
      for (const id of [...new Set<string>(b.ids)]) {
        try {
          const r = await this.editarLancamento(id, { categoria_id: b.categoria_id });
          aplicados++;
          if (r.transferencia) transferencias++;
        } catch (e: any) {
          recusados.push(e?.message || 'Não foi possível trocar a categoria');
        }
      }
      return { aplicados, transferencias, ignorados: recusados.length, motivo: recusados[0] || null };
    }
    const r = await this.db.lancamento.updateMany({
      where: { id: { in: b.ids }, categoria_id: null, transf_par_id: null },
      data: { categoria_id: b.categoria_id, categoria_auto: false },
    });
    let transferencias = 0;
    for (const id of b.ids) {
      const t = await sincronizarTransferencia(this.db, id);
      if (t.status === 'criado' || t.status === 'ligado') transferencias++;
    }
    return { aplicados: r.count, transferencias };
  }

  // ---------- aplicações (transferência entre contas) ----------
  async desfazerTransferencia(lanc: any, tx: Db = this.db) {
    if (!lanc.transf_par_id) return;
    const [origId, espelhoId] = lanc.transf_espelho ? [lanc.transf_par_id, lanc.id] : [lanc.id, lanc.transf_par_id];
    await tx.lancamento.deleteMany({ where: { id: espelhoId, hash: { startsWith: 'transf|' } } });
    await tx.lancamento.updateMany({ where: { id: { in: [origId, espelhoId] } }, data: { transf_par_id: null, transf_conta_id: null, transf_espelho: false } });
  }

  private async vincularAplicacao(lanc: any, destino: any): Promise<boolean> {
    if (lanc.transf_par_id || lanc.vinculos.length || lanc.conta_id === destino.id) return false;
    if (await this.db.devolucaoReceber.findUnique({ where: { lancamento_id: lanc.id } })) return false;
    if (await this.db.freteVinculo.findUnique({ where: { lancamento_id: lanc.id } })) return false;
    const origem = (await this.db.contaBancaria.findUnique({ where: { id: lanc.conta_id } })) || ({} as any);
    if (tipoConta(origem) !== 'corrente') return false;
    return this.db.$transaction(async (tx) => {
      const real = await tx.lancamento.findFirst({
        where: { conta_id: destino.id, data: lanc.data, valor: -lanc.valor, transf_par_id: null, vinculos: { none: {} } },
      });
      if (real) {
        // lançamento correspondente já importado no extrato da conta de aplicações
        await tx.lancamento.update({ where: { id: real.id }, data: { categoria_id: null, transf_par_id: lanc.id, transf_conta_id: lanc.conta_id, transf_espelho: false } });
        await tx.lancamento.update({ where: { id: lanc.id }, data: { categoria_id: null, transf_par_id: real.id, transf_conta_id: destino.id, transf_espelho: false } });
        return true;
      }
      const rotulo = lanc.valor < 0 ? 'Aplicação' : 'Resgate';
      const par = {
        id: novoId(), conta_id: destino.id, data: lanc.data, descricao: `${rotulo} · ${origem.nome || ''} · ${lanc.descricao}`,
        documento: lanc.documento || '', valor: -lanc.valor, hash: `transf|${lanc.id}`, chave: '', categoria_id: null, observacao: '',
        importacao_id: null, criado_em: agora(), transf_par_id: lanc.id, transf_conta_id: lanc.conta_id, transf_espelho: true,
      };
      try {
        await tx.lancamento.create({ data: par });
      } catch (e) {
        if (ehDuplicado(e)) return false;
        throw e;
      }
      await tx.lancamento.update({ where: { id: lanc.id }, data: { categoria_id: null, transf_par_id: par.id, transf_conta_id: destino.id, transf_espelho: false } });
      return true;
    });
  }

  async confirmarAplicacoes(b: any) {
    const destino = await this.db.contaBancaria.findUnique({ where: { id: b.conta_destino_id } });
    if (!destino || tipoConta(destino) !== 'aplicacao') throw erro(400, 'Escolha uma conta do tipo Aplicações');
    const lancs = await this.db.lancamento.findMany({ where: { id: { in: b.ids } }, include: { vinculos: true } });
    let n = 0;
    for (const l of lancs) if (await this.vincularAplicacao(l, destino)) n++;
    return { confirmados: n, ignorados: b.ids.length - n };
  }

  async removerTransferencia(id: string) {
    const lanc = await this.db.lancamento.findUnique({ where: { id } });
    if (!lanc) throw erro(404, 'Lançamento não encontrado');
    await this.desfazerTransferencia(lanc);
    return { ok: true };
  }

  async excluirLancamento(id: string, inteira: boolean) {
    const lanc = await this.db.lancamento.findUnique({ where: { id } });
    if (!lanc) throw erro(404, 'Lançamento não encontrado');
    const filtro: any = inteira && lanc.importacao_id ? { importacao_id: lanc.importacao_id } : { id };
    return this.db.$transaction(async (tx) => {
      for (const d of await tx.lancamento.findMany({ where: { ...filtro, transf_par_id: { not: null } } })) {
        await this.desfazerTransferencia(d, tx);
      }
      for (const d of await tx.lancamento.findMany({ where: { ...filtro, par_transf_id: { not: null } } as any })) {
        await desligarTransferencia(tx, d);
      }
      const ids = (await tx.lancamento.findMany({ where: filtro, select: { id: true } })).map((x) => x.id);
      for (const fv of await tx.freteVinculo.findMany({ where: { lancamento_id: { in: ids } } })) await this.desfazerFrete(tx, fv);
      await tx.devolucaoReceber.updateMany({ where: { lancamento_id: { in: ids } }, data: { status: 'aguardando_extrato', lancamento_id: null, valor_recebido: null } });
      await tx.anexoLancamento.deleteMany({ where: { lancamento_id: { in: ids } } });
      await tx.lancamentoDocFiscal.deleteMany({ where: { lancamento_id: { in: ids } } });
      const r = await tx.lancamento.deleteMany({ where: filtro });
      return { excluidos: r.count };
    }, { timeout: 60000 });
  }

  async salvarVinculos(id: string, b: any) {
    const lanc = await this.db.lancamento.findUnique({ where: { id } });
    if (!lanc) throw erro(404, 'Lançamento não encontrado');
    if (b.vinculos.length && lanc.valor >= 0) throw erro(400, 'Só pagamentos (saídas) podem ser ligados a notas de compra');
    if (b.vinculos.length && lanc.transf_par_id) throw erro(400, 'Aplicações/resgates não podem ser ligados a notas');
    const ids = b.vinculos.map((v: any) => v.nota_id);
    if (ids.length !== new Set(ids).size) throw erro(400, 'Cada nota pode aparecer só uma vez no pagamento');
    const total = soma(b.vinculos.map((v: any) => v.valor));
    if (total > Math.abs(lanc.valor) + TOL) {
      throw erro(400, `A soma das notas (R$ ${brl2(total)}) passa do valor do pagamento (R$ ${brl2(Math.abs(lanc.valor))})`);
    }
    const notas = Object.fromEntries((ids.length ? await this.db.notaCompra.findMany({ where: { id: { in: ids } } }) : []).map((n) => [n.id, n]));
    const pagos = await this.pagosPorNota(id);
    for (const v of b.vinculos) {
      const n = notas[v.nota_id];
      if (!n) throw erro(400, 'Nota não encontrada');
      const aberto = n.valor_total - (pagos[v.nota_id] || 0);
      if (v.valor > aberto + TOL) throw erro(400, `NF ${n.numero}: valor maior que o em aberto (R$ ${brl2(Math.max(aberto, 0))})`);
    }
    await this.db.$transaction([
      this.db.lancamentoVinculo.deleteMany({ where: { lancamento_id: id } }),
      this.db.lancamentoVinculo.createMany({ data: b.vinculos.map((v: any) => ({ lancamento_id: id, nota_id: v.nota_id, valor: round(v.valor, 2) })) }),
    ]);
    return { id };
  }

  // ---------- frete sobre compras (custo de aquisição) ----------
  async notasParaFrete(tx: Db = this.db) {
    const notas = await tx.notaCompra.findMany({ orderBy: { data_emissao: 'desc' } });
    const movs = await tx.movimentacao.findMany({ where: { tipo: 'entrada_nf', nota_id: { not: null } } });
    const ins = Object.fromEntries((await tx.insumo.findMany()).map((i) => [i.id, i]));
    const porNota: Record<string, any[]> = {};
    for (const m of movs) {
      const i: any = ins[m.insumo_id] || {};
      (porNota[m.nota_id] ||= []).push({
        mov_id: m.id, insumo_id: m.insumo_id, insumo_nome: i.nome || '(removido)', unidade: i.unidade_consumo_nome || i.unidade || '',
        quantidade: m.quantidade, valor: m.custo_total,
      });
    }
    return notas.map((n) => {
      const itens = porNota[n.id] || [];
      return { ...n, itens, valor_itens: soma(itens.map((x) => x.valor)), quantidade_itens: soma(itens.map((x) => x.quantidade)) };
    });
  }

  private ratear(total: number, pesos: number[]): number[] {
    const s = soma(pesos);
    const partes = pesos.map((p) => round(total * (s > 0 ? p / s : 1 / pesos.length), 2));
    partes[partes.length - 1] = round(total - soma(partes.slice(0, -1)), 2);
    return partes;
  }

  private async ajustarCusto(tx: Tx, insumoId: string, calc: (ins: any) => [number, any]) {
    const ins = await tx.insumo.findUnique({ where: { id: insumoId } });
    if (!ins) return {};
    const [novo, info] = calc(ins);
    if (novo !== ins.custo_medio) await tx.insumo.update({ where: { id: insumoId }, data: { custo_medio: novo } });
    return info;
  }

  private async desfazerFrete(tx: Tx, fv: any, apagar = true) {
    const itens: any[] = [...((fv.itens as any[]) || [])].reverse();
    for (const it of itens) {
      if (!(it.aplicado > 0)) continue;
      await this.ajustarCusto(tx, it.insumo_id, (ins) => {
        const e = ins.estoque_atual;
        if (e <= 0) return [ins.custo_medio, {}];
        const resta = it.aplicado * Math.min(1, e / it.estoque); // parte do frete que ainda está no estoque
        return [Math.max(ins.custo_medio - resta / e, 0), {}];
      });
    }
    if (apagar && fv.id) await tx.freteVinculo.deleteMany({ where: { id: fv.id } });
  }

  private async aplicarFrete(tx: Tx, notas: any[], valores: number[]) {
    const itens: any[] = [];
    const usados: Record<string, number> = {};
    for (let k = 0; k < notas.length; k++) {
      const n = notas[k];
      const fretes = this.ratear(valores[k], n.itens.map((x: any) => x.valor));
      for (let j = 0; j < n.itens.length; j++) {
        const item = n.itens[j];
        const f = fretes[j];
        const q = item.quantidade;
        const iid = item.insumo_id;
        const info: any = await this.ajustarCusto(tx, iid, (ins) => {
          const e = ins.estoque_atual;
          const unid = q > 0 ? Math.max(Math.min(e - (usados[iid] || 0), q), 0) : 0;
          const aplicado = q > 0 ? (f / q) * unid : 0;
          const base = { estoque: e, custo_antes: ins.custo_medio };
          if (e <= 0 || aplicado <= 0) return [ins.custo_medio, { ...base, aplicado: 0, unidades: 0, custo_depois: ins.custo_medio }];
          const novo = ins.custo_medio + aplicado / e;
          return [novo, { ...base, aplicado, unidades: unid, custo_depois: novo }];
        });
        usados[iid] = (usados[iid] || 0) + (info.unidades || 0);
        itens.push({
          nota_id: n.id, mov_id: item.mov_id, insumo_id: iid, insumo_nome: item.insumo_nome, unidade: item.unidade, quantidade: q,
          valor_item: item.valor, frete: f, ...info,
        });
      }
    }
    return itens;
  }

  async salvarFrete(id: string, b: any) {
    const lanc = await this.db.lancamento.findUnique({ where: { id } });
    if (!lanc) throw erro(404, 'Lançamento não encontrado');
    if (lanc.valor >= 0 || lanc.transf_par_id) throw erro(400, 'Só pagamentos (saídas) podem ser frete sobre compras');
    const cat = lanc.categoria_id ? await this.db.categoria.findUnique({ where: { id: lanc.categoria_id } }) : null;
    if (!cat || cat.sistema !== 'frete_compra') throw erro(400, 'Classifique o lançamento como "Frete sobre compras" antes de vincular notas');
    const ids = b.notas.map((n: any) => n.nota_id);
    if (ids.length !== new Set(ids).size) throw erro(400, 'Cada nota pode aparecer só uma vez');
    const total = round(soma(b.notas.map((n: any) => n.valor)), 2);
    if (Math.abs(total - Math.abs(lanc.valor)) > 0.01) {
      throw erro(400, `A soma do rateio (R$ ${brl2(total)}) precisa fechar com o frete (R$ ${brl2(Math.abs(lanc.valor))})`);
    }
    const r = await this.db.$transaction(async (tx) => {
      const todas = Object.fromEntries((await this.notasParaFrete(tx)).map((n) => [n.id, n]));
      const notas = b.notas.map((n: any) => {
        const nota = todas[n.nota_id];
        if (!nota) throw erro(400, 'Nota não encontrada');
        if (!nota.itens.length) throw erro(400, `NF ${nota.numero} não tem itens de estoque para receber o frete`);
        return nota;
      });
      const antigo = await tx.freteVinculo.findUnique({ where: { lancamento_id: id } });
      if (antigo) await this.desfazerFrete(tx, antigo);
      const itens = await this.aplicarFrete(tx, notas, b.notas.map((n: any) => n.valor));
      const doc = {
        id: novoId(), lancamento_id: id, criterio: b.criterio, criado_em: agora(),
        notas: notas.map((n: any, k: number) => ({ nota_id: n.id, numero: n.numero, fornecedor: n.fornecedor, valor: round(b.notas[k].valor, 2) })),
        itens,
      };
      await tx.freteVinculo.create({ data: doc });
      return doc;
    }, { timeout: 60000 });
    await recalcularPepsSeguro(this.db);
    return r;
  }

  async removerFrete(id: string) {
    await this.db.$transaction(async (tx) => {
      const fv = await tx.freteVinculo.findUnique({ where: { lancamento_id: id } });
      if (!fv) throw erro(404, 'Nenhum frete vinculado');
      await this.desfazerFrete(tx, fv);
      return { ok: true };
    });
    await recalcularPepsSeguro(this.db);
    return { ok: true };
  }

  // ---------- visão geral ----------
  async dashboard(q: any) {
    const contas = await this.contasComSaldo();
    const f = filtroLanc(q.conta_id, q.inicio, q.fim);
    const ent = await this.db.lancamento.aggregate({ where: { ...f, transf_par_id: null, valor: { gt: 0 } }, _sum: { valor: true } });
    const sai = await this.db.lancamento.aggregate({ where: { ...f, transf_par_id: null, valor: { lt: 0 } }, _sum: { valor: true } });
    const semId = await this.db.lancamento.count({ where: { ...f, valor: { lt: 0 }, categoria_id: null, vinculos: { none: {} }, transf_par_id: null } });
    // medidor de conciliação: quantos pagamentos do período existem (identificados = total - sem identificação)
    const pagamentos = await this.db.lancamento.count({ where: { ...f, valor: { lt: 0 } } });
    const todasNotas = await this.notasComPagamento();
    const notas = todasNotas.filter((n) => n.em_aberto > TOL);
    const selecionadas = contas.filter((c) => !q.conta_id || c.id === q.conta_id);
    const series = await this.saldos30Dias(contas);
    return {
      saldo: soma(selecionadas.map((c) => c.saldo)),
      contas: contas.map((c) => ({ ...c, serie_30d: series[c.id] || [] })),
      pagamentos_total: pagamentos,
      entradas: ent._sum.valor || 0,
      saidas: Math.abs(sai._sum.valor || 0),
      pagamentos_sem_identificacao: semId,
      notas_em_aberto_total: soma(notas.map((n) => n.em_aberto)),
      notas_em_aberto: notas.slice(0, 10),
      notas_em_aberto_qtd: notas.length,
      notas_quitadas: todasNotas.filter((n) => n.quitada).sort((a: any, b: any) => (a.quitada_em < b.quitada_em ? 1 : -1)),
    };
  }

  /** Saldo de cada conta no fim de cada um dos últimos 30 dias (31 pontos, do mais antigo até hoje), para o sparkline. */
  private async saldos30Dias(contas: { id: string; saldo: number }[]): Promise<Record<string, { data: string; saldo: number }[]>> {
    const hj = parseData(hoje());
    const dias = Array.from({ length: 31 }, (_, i) => isoData(somarDias(hj, i - 30)));
    const g = await this.db.lancamento.groupBy({ by: ['conta_id', 'data'], _sum: { valor: true }, where: { data: { gt: dias[0] } } });
    const mov: Record<string, Record<string, number>> = {};
    for (const x of g) (mov[x.conta_id] ||= {})[x.data] = x._sum.valor || 0;
    const out: Record<string, { data: string; saldo: number }[]> = {};
    for (const c of contas) {
      const m = mov[c.id] || {};
      // lançamentos com data depois de hoje (ex.: manuais agendados) já estão no saldo atual: tira antes de voltar no tempo
      let s = c.saldo - soma(Object.entries(m).filter(([d]) => d > dias[30]).map(([, v]) => v));
      const pts: { data: string; saldo: number }[] = [];
      for (let i = 30; i >= 0; i--) {
        pts.unshift({ data: dias[i], saldo: round(s, 2) });
        s -= m[dias[i]] || 0;
      }
      out[c.id] = pts;
    }
    return out;
  }

  // ---------- relatório para a contabilidade ----------
  async dadosRelatorio(contaId?: string, inicio?: string, fim?: string) {
    const contas = (await this.db.contaBancaria.findMany({ orderBy: { nome: 'asc' } })).filter((c) => !contaId || c.id === contaId);
    if (contaId && !contas.length) throw erro(404, 'Conta não encontrada');
    const ids = contas.map((c) => c.id);
    const nomes = Object.fromEntries(contas.map((c) => [c.id, c.nome]));
    const tipos = Object.fromEntries(contas.map((c) => [c.id, tipoConta(c)]));
    const anteriores: Record<string, number> = Object.fromEntries(contas.map((c) => [c.id, c.saldo_inicial || 0]));
    if (inicio) {
      const g = await this.db.lancamento.groupBy({ by: ['conta_id'], _sum: { valor: true }, where: { conta_id: { in: ids }, data: { lt: inicio } } });
      g.forEach((x) => (anteriores[x.conta_id] += x._sum.valor || 0));
    }
    const f: any = filtroLanc(undefined, inicio, fim);
    f.conta_id = { in: ids };
    const lancs = await this.db.lancamento.findMany({ where: f, include: { vinculos: true }, orderBy: [{ data: 'asc' }, { criado_em: 'asc' }] });
    const cats = Object.fromEntries((await this.db.categoria.findMany()).map((c) => [c.id, c.nome]));
    const notaIds = [...new Set(lancs.flatMap((l) => l.vinculos.map((v) => v.nota_id)))];
    const notas = Object.fromEntries((notaIds.length ? await this.db.notaCompra.findMany({ where: { id: { in: notaIds } } }) : []).map((n) => [n.id, n]));
    const ligsFiscais = lancs.length ? await this.db.lancamentoDocFiscal.findMany({ where: { lancamento_id: { in: lancs.map((l) => l.id) } } }) : [];
    const docsFiscais = Object.fromEntries((ligsFiscais.length ? await this.db.docFiscal.findMany({ where: { id: { in: ligsFiscais.map((l) => l.doc_id) } } }) : []).map((d) => [d.id, d]));
    const fiscaisPorLanc: Record<string, string[]> = {};
    for (const l of ligsFiscais) if (docsFiscais[l.doc_id]) (fiscaisPorLanc[l.lancamento_id] ||= []).push(this.rotuloFiscal(docsFiscais[l.doc_id]));
    const linhas: any[] = [];
    const classes: Record<string, any> = {};
    const qtdAnexos = await this.contarAnexos(lancs.map((l) => l.id));
    const resumo: Record<string, any> = Object.fromEntries(ids.map((i) => [i, { nome: nomes[i], anterior: anteriores[i], entradas: 0, saidas: 0 }]));
    for (const l of lancs) {
      let classe: string;
      if (l.transf_par_id) {
        const saiuDaCorrente = (l.valor < 0) === (tipos[l.conta_id] === 'corrente');
        classe = saiuDaCorrente ? 'Aplicação financeira' : 'Resgate de aplicação';
      } else if (l.categoria_id && cats[l.categoria_id]) classe = cats[l.categoria_id];
      else if (l.vinculos.length || fiscaisPorLanc[l.id]) classe = 'Pagamento de fornecedor';
      else classe = 'Sem classificação';
      const nfs = [...l.vinculos.filter((v) => notas[v.nota_id]).map((v) => `NF ${notas[v.nota_id].numero}`), ...(fiscaisPorLanc[l.id] || [])].join('; ');
      linhas.push({
        data: l.data, conta: nomes[l.conta_id], notas: nfs, descricao: l.descricao, documento: l.documento || '', classificacao: classe,
        observacao: l.observacao || '', valor: l.valor, anexos: qtdAnexos[l.id] || 0,
      });
      const d = (classes[classe] ||= { qtd: 0, entradas: 0, saidas: 0 });
      d.qtd++;
      const k = l.valor > 0 ? 'entradas' : 'saidas';
      d[k] += Math.abs(l.valor);
      resumo[l.conta_id][k] += Math.abs(l.valor);
    }
    for (const c of Object.values<any>(resumo)) c.final = c.anterior + c.entradas - c.saidas;
    return {
      inicio, fim, contaNome: contaId ? nomes[contaId] : 'Todas as contas', saldoAnterior: soma(Object.values(anteriores)),
      linhas, contas: Object.values(resumo), classes, notas, nome: `movimentacao_bancaria_${inicio || 'inicio'}_a_${fim || 'hoje'}`,
      lancIds: lancs.map((l) => l.id),
      docsFiscais: Object.values(docsFiscais),
      lancPorId: Object.fromEntries(lancs.map((l) => [l.id, { data: l.data, descricao: l.descricao, valor: l.valor, conta: nomes[l.conta_id] }])),
    };
  }

  // ---------- notas do Fiscal ligadas e sugestões de nota ----------
  private rotuloFiscal(d: any) {
    return `${d.tipo === 'nfse' ? 'NFS-e' : 'NF-e'} ${d.numero || ''}`.trim();
  }

  async marcarDocsFiscais(itens: any[]) {
    if (!itens.length) return;
    const ligs = await this.db.lancamentoDocFiscal.findMany({ where: { lancamento_id: { in: itens.map((i) => i.id) } } });
    const docs = Object.fromEntries((ligs.length ? await this.db.docFiscal.findMany({
      where: { id: { in: ligs.map((l) => l.doc_id) } }, select: { id: true, tipo: true, numero: true, emitente_nome: true, data_emissao: true, valor: true, chave: true, resumo: true },
    }) : []).map((d) => [d.id, d]));
    const chaves = Object.values(docs).map((d: any) => d.chave);
    const noEstoque = new Set(chaves.length ? (await this.db.notaCompra.findMany({ where: { chave_acesso: { in: chaves } }, select: { chave_acesso: true } })).map((n) => n.chave_acesso) : []);
    const por: Record<string, any[]> = {};
    for (const l of ligs) if (docs[l.doc_id]) (por[l.lancamento_id] ||= []).push({ ...docs[l.doc_id], doc_id: l.doc_id, valor_ligado: l.valor, importada: noEstoque.has(docs[l.doc_id].chave) });
    for (const i of itens) i.docs_fiscais = por[i.id] || [];
  }

  /** Notas candidatas (mesmo valor, emitidas até 60 dias antes ou 5 dias depois do pagamento). Não liga nada: só sugere. */
  private async candidatos() {
    const notas = (await this.notasComPagamento()).filter((n) => n.em_aberto > TOL);
    const chavesEstoque = new Set((await this.db.notaCompra.findMany({ select: { chave_acesso: true } })).map((n) => n.chave_acesso));
    const usados = await this.db.lancamentoDocFiscal.groupBy({ by: ['doc_id'], _sum: { valor: true } });
    const usado = Object.fromEntries(usados.map((u) => [u.doc_id, u._sum.valor || 0]));
    const fiscais = (await this.db.docFiscal.findMany({
      where: { situacao: 'autorizada' },
      select: { id: true, tipo: true, chave: true, numero: true, emitente_nome: true, emitente_cnpj: true, data_emissao: true, valor: true, descricao: true, resumo: true },
    })).filter((d) => !(d.tipo === 'nfe' && chavesEstoque.has(d.chave)))
      .map((d) => ({ ...d, em_aberto: Math.max(d.valor - (usado[d.id] || 0), 0) }))
      .filter((d) => d.em_aberto > TOL);
    return { notas, fiscais };
  }

  private sugerir(lanc: any, c: { notas: any[]; fiscais: any[] }, ignorar: { notas: Set<string>; fiscais: Set<string> }) {
    if (!(lanc.valor < 0) || lanc.transferencia) return [];
    const v = Math.abs(lanc.valor);
    const ref = parseData(lanc.data);
    const perto = (data: string) => {
      if (!data) return null;
      const dias = difDias(ref, parseData(data)); // positivo = nota antes do pagamento
      return dias >= -5 && dias <= 60 ? dias : null;
    };
    const igual = (x: number) => Math.abs(x - v) <= 0.05;
    const out: any[] = [];
    for (const n of c.notas) {
      if (ignorar.notas.has(n.id) || !(igual(n.em_aberto) || igual(n.valor_total))) continue;
      const dias = perto(n.data_emissao);
      if (dias === null) continue;
      out.push({ origem: 'compra', id: n.id, rotulo: `NF ${n.numero}`, nome: n.fornecedor, data: n.data_emissao, valor: n.valor_total, em_aberto: n.em_aberto, dias });
    }
    for (const d of c.fiscais) {
      if (ignorar.fiscais.has(d.id) || !(igual(d.em_aberto) || igual(d.valor))) continue;
      const dias = perto(d.data_emissao);
      if (dias === null) continue;
      out.push({ origem: 'fiscal', id: d.id, tipo: d.tipo, rotulo: this.rotuloFiscal(d), nome: d.emitente_nome, data: d.data_emissao, valor: d.valor,
        em_aberto: d.em_aberto, dias, descricao: d.descricao });
    }
    // quem tem o nome do fornecedor na descrição do extrato aparece primeiro
    const desc = ` ${normalizar(lanc.descricao)} `;
    const genericas = new Set(['ltda', 'eireli', 'comercio', 'industria', 'servicos', 'brasil', 'com', 'ind', 'dec', 'me', 'epp', 'sa']);
    for (const x of out) {
      const palavras = normalizar(x.nome || '').split(' ').filter((w) => w.length >= 4 && !genericas.has(w));
      x.nome_confere = palavras.some((w) => desc.includes(` ${w} `));
    }
    return out.sort((a, b) => Number(b.nome_confere) - Number(a.nome_confere) || Math.abs(a.dias) - Math.abs(b.dias));
  }

  async marcarSugestoes(itens: any[]) {
    const alvo = itens.filter((i) => i.valor < 0 && !i.transferencia && !i.vinculos.length && !(i.docs_fiscais || []).length);
    if (!alvo.length) return;
    const c = await this.candidatos();
    const vazio = { notas: new Set<string>(), fiscais: new Set<string>() };
    for (const i of alvo) {
      const s = this.sugerir(i, c, vazio);
      if (s.length) i.sugestao_nota = { ...s[0], total: s.length };
    }
  }

  async sugestoesDoLancamento(id: string) {
    const lanc: any = serLanc(await this.db.lancamento.findUnique({ where: { id }, include: { vinculos: true } }));
    if (!lanc) throw erro(404, 'Lançamento não encontrado');
    const ligs = await this.db.lancamentoDocFiscal.findMany({ where: { lancamento_id: id } });
    return this.sugerir(lanc, await this.candidatos(), { notas: new Set(lanc.vinculos.map((v: any) => v.nota_id)), fiscais: new Set(ligs.map((l) => l.doc_id)) });
  }

  /** Notas do Fiscal disponíveis para ligar manualmente (com valor ainda em aberto). */
  async fiscaisParaLigar(id: string) {
    const ligs = await this.db.lancamentoDocFiscal.findMany({ where: { lancamento_id: id } });
    const meus = new Set(ligs.map((l) => l.doc_id));
    const { fiscais } = await this.candidatos();
    const ja = meus.size ? await this.db.docFiscal.findMany({ where: { id: { in: [...meus] } } }) : [];
    const lista = [...fiscais.filter((d) => !meus.has(d.id)), ...ja.map((d) => ({ ...d, em_aberto: d.valor }))];
    return lista.sort((a, b) => (a.data_emissao < b.data_emissao ? 1 : -1)).map((d) => ({
      id: d.id, tipo: d.tipo, numero: d.numero, emitente_nome: d.emitente_nome, data_emissao: d.data_emissao, valor: d.valor, em_aberto: d.em_aberto,
      resumo: (d as any).resumo,
    }));
  }

  async salvarDocsFiscais(id: string, b: any) {
    const lanc = await this.db.lancamento.findUnique({ where: { id }, include: { vinculos: true } });
    if (!lanc) throw erro(404, 'Lançamento não encontrado');
    if (b.docs.length && (lanc.valor >= 0 || lanc.transf_par_id)) throw erro(400, 'Só pagamentos (saídas) podem ser ligados a notas');
    const ids = b.docs.map((d: any) => d.doc_id);
    if (ids.length !== new Set(ids).size) throw erro(400, 'Cada nota pode aparecer só uma vez');
    const total = soma(b.docs.map((d: any) => d.valor)) + soma(lanc.vinculos.map((v) => v.valor));
    if (total > Math.abs(lanc.valor) + TOL) throw erro(400, `A soma das notas (R$ ${brl2(total)}) passa do valor do pagamento (R$ ${brl2(Math.abs(lanc.valor))})`);
    if (ids.length && (await this.db.docFiscal.count({ where: { id: { in: ids } } })) !== ids.length) throw erro(400, 'Nota do Fiscal não encontrada');
    await this.db.$transaction([
      this.db.lancamentoDocFiscal.deleteMany({ where: { lancamento_id: id } }),
      this.db.lancamentoDocFiscal.createMany({ data: b.docs.map((d: any) => ({ lancamento_id: id, doc_id: d.doc_id, valor: round(d.valor, 2) })) }),
    ]);
    return { id };
  }

  // ---------- anexos dos lançamentos (PDF) ----------
  /** Contas a pagar e faturas de cartão ligadas a cada lançamento: os PDFs delas também valem para o lançamento. */
  private async origensLigadas(ids: string[]): Promise<Record<string, { conta_id: string; descricao: string }[]>> {
    const out: Record<string, { conta_id: string; descricao: string }[]> = {};
    if (!ids.length) return out;
    for (const c of await this.db.contaPagar.findMany({ where: { lancamento_id: { in: ids } }, select: { id: true, descricao: true, lancamento_id: true } })) {
      (out[c.lancamento_id] ||= []).push({ conta_id: c.id, descricao: `Conta a pagar: ${c.descricao}` });
    }
    const vincs = await this.db.vinculoFatura.findMany({ where: { lancamento_id: { in: ids } } });
    const cartoes = Object.fromEntries((await this.db.cartao.findMany()).map((c) => [c.id, c.nome]));
    for (const v of vincs) {
      const [a, m] = v.competencia.split('-');
      (out[v.lancamento_id] ||= []).push({ conta_id: `fatura__${v.cartao_id}__${v.competencia}`, descricao: `Fatura ${cartoes[v.cartao_id] || ''} ${m}/${a}` });
    }
    return out;
  }

  async contarAnexos(ids: string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    if (!ids.length) return out;
    for (const g of await this.db.anexoLancamento.groupBy({ by: ['lancamento_id'], _count: { _all: true }, where: { lancamento_id: { in: ids } } })) {
      out[g.lancamento_id] = g._count._all;
    }
    const lig = await this.origensLigadas(ids);
    const contaIds = Object.values(lig).flat().map((x) => x.conta_id);
    if (contaIds.length) {
      const porConta = Object.fromEntries((await this.db.anexoContaPagar.groupBy({ by: ['conta_id'], _count: { _all: true }, where: { conta_id: { in: contaIds } } }))
        .map((g) => [g.conta_id, g._count._all]));
      for (const [lid, lista] of Object.entries(lig)) for (const x of lista) out[lid] = (out[lid] || 0) + (porConta[x.conta_id] || 0);
    }
    return out;
  }

  /** PDFs do lançamento: os anexados nele e os das contas a pagar/faturas ligadas a ele. */
  async anexosDoLancamento(ids: string[], comConteudo = false) {
    const sel: any = { id: true, tipo: true, nome: true, tamanho: true, criado_em: true };
    if (comConteudo) sel.conteudo = true;
    const proprios = ids.length ? await this.db.anexoLancamento.findMany({ where: { lancamento_id: { in: ids } }, select: { ...sel, lancamento_id: true }, orderBy: { criado_em: 'asc' } }) : [];
    const out: any[] = proprios.map((a: any) => ({ ...a, origem: 'lancamento', origem_desc: 'Anexado no lançamento' }));
    const lig = await this.origensLigadas(ids);
    const mapa: Record<string, { lid: string; descricao: string }> = {};
    for (const [lid, lista] of Object.entries(lig)) for (const x of lista) mapa[x.conta_id] = { lid, descricao: x.descricao };
    const contaIds = Object.keys(mapa);
    if (contaIds.length) {
      for (const a of await this.db.anexoContaPagar.findMany({ where: { conta_id: { in: contaIds } }, select: { ...sel, conta_id: true }, orderBy: { criado_em: 'asc' } }) as any[]) {
        out.push({ ...a, lancamento_id: mapa[a.conta_id].lid, origem: 'conta_pagar', origem_desc: mapa[a.conta_id].descricao });
      }
    }
    return out;
  }

  async anexarNoLancamento(id: string, b: any, pdf: { conteudo: any; nome: string }) {
    if (!(await this.db.lancamento.findUnique({ where: { id } }))) throw erro(404, 'Lançamento não encontrado');
    const doc = { id: novoId(), lancamento_id: id, tipo: b.tipo, nome: pdf.nome, tamanho: pdf.conteudo.length, criado_em: agora() };
    await this.db.anexoLancamento.create({ data: { ...doc, conteudo: pdf.conteudo as any } });
    return doc;
  }

  // ---------- devoluções a receber ----------
  async devolucoesComNome(where: any) {
    const devs = await this.db.devolucaoReceber.findMany({ where, orderBy: { data: 'desc' } });
    const insIds = [...new Set(devs.map((d) => d.insumo_id))];
    const ins = Object.fromEntries((insIds.length ? await this.db.insumo.findMany({ where: { id: { in: insIds } }, select: { id: true, nome: true } }) : []).map((i) => [i.id, i.nome]));
    return devs.map((d) => ({ ...d, insumo_nome: ins[d.insumo_id] || '(removido)' }));
  }

  private async marcarDevolucoes(itens: any[]) {
    const creditos = itens.filter((i) => i.valor > 0 && !i.transferencia);
    if (!creditos.length) return;
    const ligadas = Object.fromEntries((await this.devolucoesComNome({ lancamento_id: { in: creditos.map((i) => i.id) } })).map((d) => [d.lancamento_id, d]));
    const pendentes = await this.devolucoesComNome({ status: 'aguardando_extrato' });
    const pega = (o: any, ks: string[]) => Object.fromEntries(ks.map((k) => [k, o[k]]));
    for (const i of creditos) {
      const d = ligadas[i.id];
      i.devolucao = d ? pega(d, ['id', 'fornecedor', 'nf_origem', 'insumo_nome', 'valor', 'valor_recebido']) : null;
      const sug = d ? null : pendentes.find((p) => Math.abs(p.valor - i.valor) < 0.005 && Math.abs(difDias(parseData(i.data), parseData(p.data))) <= DIAS_DEVOLUCAO);
      i.devolucao_sugerida = sug ? pega(sug, ['id', 'fornecedor', 'insumo_nome', 'valor', 'data']) : null;
    }
  }

  async vincularDevolucao(devId: string, lancamentoId: string) {
    const lanc = await this.db.lancamento.findUnique({ where: { id: lancamentoId } });
    if (!lanc || lanc.valor <= 0 || lanc.transf_par_id) throw erro(400, 'Escolha um crédito do extrato bancário');
    if (await this.db.devolucaoReceber.findFirst({ where: { lancamento_id: lancamentoId, id: { not: devId } } })) {
      throw erro(409, 'Este crédito já está vinculado a outra devolução');
    }
    try {
      const r = await this.db.devolucaoReceber.updateMany({
        where: { id: devId, status: 'aguardando_extrato' },
        data: { status: 'conciliado', lancamento_id: lancamentoId, valor_recebido: round(lanc.valor, 2), conciliado_em: agora() },
      });
      if (r.count === 0) throw erro(409, 'Esta devolução não está mais aguardando extrato');
    } catch (e) {
      if (ehDuplicado(e)) throw erro(409, 'Este crédito já está vinculado a outra devolução');
      throw e;
    }
    return { ok: true };
  }

  async desvincularDevolucao(devId: string) {
    await this.db.devolucaoReceber.updateMany({ where: { id: devId }, data: { status: 'aguardando_extrato', lancamento_id: null, valor_recebido: null } });
    return { ok: true };
  }
}
