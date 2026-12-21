import { Body, Controller, Delete, Get, HttpException, Param, Post, Put, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { AnexoIn, enviarPdf, lerPdf } from '../common/anexos';
import {
  agora, competencia, diaNoMes, difDias, ehDuplicado, erro, hoje, isoData, novoId, parseData, round, soma, somarDias, somarMeses, TOL,
  validar, zData, zn,
} from '../common/util';

const PASSO: Record<string, number> = { mensal: 1, trimestral: 3, anual: 12 };
const HORIZONTE_MESES = 3;

const ContaIn = z.object({
  descricao: z.string().trim().min(1),
  fornecedor: z.string().default(''),
  categoria_id: z.string().nullable().optional(),
  valor: zn(z.number().gt(0)),
  vencimento: zData,
  observacao: z.string().default(''),
  repeticao: z.enum(['unica', 'parcelada', 'recorrente']).default('unica'),
  parcelas: zn(z.number().int().min(1).max(120).default(1)),
  periodicidade: z.enum(['mensal', 'trimestral', 'anual']).default('mensal'),
  dia: zn(z.number().int().min(1).max(31).default(1)),
  tipo_valor: z.enum(['fixo', 'variavel']).default('fixo'),
  inicio: zData.nullable().optional(),
  termino: zData.nullable().optional(),
  ajuste: z.enum(['manter', 'antecipar', 'adiar']).default('manter'),
});
const PagarIn = z.object({
  data_pagamento: zData,
  valor_pago: zn(z.number().gt(0)),
  conta_id: z.string().nullable().optional(),
  lancamento_id: z.string().nullable().optional(),
});
const VincularIn = z.object({ lancamento_id: z.string() });

// ---------- feriados nacionais e dias úteis ----------
function pascoa(ano: number): Date {
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100;
  const d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31);
  return new Date(Date.UTC(ano, mes - 1, ((h + l - 7 * m + 114) % 31) + 1));
}
const cacheFeriados: Record<number, Set<string>> = {};
function feriados(ano: number): Set<string> {
  if (cacheFeriados[ano]) return cacheFeriados[ano];
  const fixos = [[1, 1], [4, 21], [5, 1], [9, 7], [10, 12], [11, 2], [11, 15], [11, 20], [12, 25]].map(([m, d]) => isoData(new Date(Date.UTC(ano, m - 1, d))));
  const p = pascoa(ano);
  const moveis = [-48, -47, -2, 60].map((n) => isoData(somarDias(p, n)));
  return (cacheFeriados[ano] = new Set([...fixos, ...moveis]));
}
function diaUtil(d: Date): boolean {
  const w = d.getUTCDay();
  return w >= 1 && w <= 5 && !feriados(d.getUTCFullYear()).has(isoData(d));
}
function ajustar(d: Date, regra: string): Date {
  const passo = regra === 'antecipar' ? -1 : regra === 'adiar' ? 1 : 0;
  while (passo && !diaUtil(d)) d = somarDias(d, passo);
  return d;
}

const separarFatura = (cid: string): [string, string] => {
  const [, cartaoId, comp] = cid.split('__');
  return [cartaoId, comp];
};

@Controller('api/fin/contas-pagar')
export class ContasPagarController {
  constructor(private readonly db: PrismaService) {}

  // ---------- recorrências ----------
  private contaDaRecorrencia(rec: any, comp: string, base: Date) {
    return {
      id: novoId(), descricao: rec.descricao, fornecedor: rec.fornecedor || '', categoria_id: rec.categoria_id ?? null, valor: rec.valor,
      valor_estimado: rec.tipo_valor === 'variavel', vencimento: isoData(ajustar(base, rec.ajuste)), observacao: rec.observacao || '',
      recorrencia_id: rec.id, competencia: comp, status: 'aberta', criado_em: agora(),
    };
  }

  private async gerarRecorrencias() {
    const limite = parseData(hoje());
    const [a, m] = somarMeses(limite.getUTCFullYear(), limite.getUTCMonth() + 1, HORIZONTE_MESES);
    const horizonte = diaNoMes(a, m, limite.getUTCDate());
    for (const rec of await this.db.recorrenciaPagar.findMany({ where: { status: 'ativa' } })) {
      const ini = parseData(rec.inicio);
      const fim = rec.termino ? parseData(rec.termino) : null;
      const desde = rec.retomada_em ? parseData(rec.retomada_em) : null;
      const excluidas: string[] = (rec.excluidas as any) || [];
      const existentes = new Set((await this.db.contaPagar.findMany({ where: { recorrencia_id: rec.id }, select: { competencia: true } })).map((c) => c.competencia));
      const novos = [];
      for (let k = 0; k < 600; k++) {
        const [ano, mes] = somarMeses(ini.getUTCFullYear(), ini.getUTCMonth() + 1, k * PASSO[rec.periodicidade]);
        const base = diaNoMes(ano, mes, rec.dia);
        if (base > horizonte || (fim && base > fim)) break;
        const comp = competencia(ano, mes);
        if (base < ini || (desde && base < desde) || existentes.has(comp) || excluidas.includes(comp)) continue;
        novos.push(this.contaDaRecorrencia(rec, comp, base));
      }
      if (novos.length) await this.db.contaPagar.createMany({ data: novos, skipDuplicates: true });
    }
  }

  /** Apaga contas a pagar e os PDFs anexados a elas. */
  private async apagarContas(where: any): Promise<number> {
    const ids = (await this.db.contaPagar.findMany({ where, select: { id: true } })).map((c) => c.id);
    if (!ids.length) return 0;
    await this.db.anexoContaPagar.deleteMany({ where: { conta_id: { in: ids } } });
    const r = await this.db.contaPagar.deleteMany({ where: { id: { in: ids } } });
    return r.count;
  }

  private async getConta(cid: string) {
    const c = await this.db.contaPagar.findUnique({ where: { id: cid } });
    if (!c) throw erro(404, 'Conta não encontrada');
    return c;
  }

  /** Média das últimas 3 pagas por recorrência de valor variável. */
  private async estimativas(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const rec of await this.db.recorrenciaPagar.findMany({ where: { tipo_valor: 'variavel' }, select: { id: true } })) {
      const pagas = await this.db.contaPagar.findMany({ where: { recorrencia_id: rec.id, status: 'paga' }, orderBy: { vencimento: 'desc' }, take: 3 });
      if (pagas.length) out[rec.id] = round(soma(pagas.map((p) => p.valor_pago || 0)) / pagas.length, 2);
    }
    return out;
  }

  // ---------- faturas de cartão (origem: extrato do cartão — linhas importadas e lançamentos manuais) ----------
  /** Faturas já pagas: registro de pagamento ou (dados antigos) todas as parcelas marcadas como pagas. */
  private async faturasPagas(): Promise<Record<string, { valor_pago: number | null; conta_id: string | null; data_pagamento: string | null }>> {
    const out: Record<string, any> = {};
    const antigas: Record<string, { todas: boolean; datas: string[] }> = {};
    for (const p of await this.db.parcelaCartao.findMany()) {
      const g = (antigas[`${p.cartao_id}|${p.competencia}`] ||= { todas: true, datas: [] });
      if (!p.paga) g.todas = false; else if (p.data_pagamento) g.datas.push(p.data_pagamento);
    }
    for (const [k, g] of Object.entries(antigas)) if (g.todas && g.datas.length) out[k] = { valor_pago: null, conta_id: null, data_pagamento: g.datas.sort()[g.datas.length - 1] };
    for (const p of (await this.db.pagamentoFatura.findMany()) as any[]) {
      const k = `${p.cartao_id}|${p.competencia}`;
      out[k] = { valor_pago: p.valor_pago, conta_id: p.conta_id, data_pagamento: p.data_pagamento || out[k]?.data_pagamento || null };
    }
    return out;
  }

  private async faturas() {
    const cartoes = Object.fromEntries((await this.db.cartao.findMany()).map((c) => [c.id, c]));
    if (!Object.keys(cartoes).length) return [];
    const grupos: Record<string, { cid: string; comp: string; total: number }> = {};
    const linhas: any[] = await (this.db as any).cartaoLancamento.findMany({ where: { pagamento: false }, select: { cartao_id: true, fatura: true, valor: true } });
    for (const l of linhas) {
      if (!l.fatura) continue;
      const g = (grupos[`${l.cartao_id}|${l.fatura}`] ||= { cid: l.cartao_id, comp: l.fatura, total: 0 });
      g.total -= l.valor; // compras são negativas
    }
    const vincs = Object.fromEntries((await this.db.vinculoFatura.findMany()).map((v) => [`${v.cartao_id}|${v.competencia}`, v.lancamento_id]));
    const pagas = await this.faturasPagas();
    // "Pagamento recebido" no extrato do cartão perto do vencimento = fatura paga
    const pagExtrato: any[] = await (this.db as any).cartaoLancamento.findMany({ where: { pagamento: true }, select: { id: true, cartao_id: true, data: true, valor: true }, orderBy: { data: 'asc' } });
    const usados = new Set<string>();
    const out = [];
    for (const [chave, g] of Object.entries(grupos)) {
      const cartao: any = cartoes[g.cid];
      const total = round(g.total, 2);
      if (!cartao || total <= 0.005) continue;
      const [a, m] = g.comp.split('-');
      const venc = isoData(diaNoMes(Number(a), Number(m), cartao.dia_vencimento));
      let pg: any = pagas[chave];
      if (!pg) {
        const dias = (x: string) => (parseData(x).getTime() - parseData(venc).getTime()) / 864e5;
        const c = pagExtrato.filter((p) => p.cartao_id === g.cid && !usados.has(p.id) && dias(p.data) >= -12 && dias(p.data) <= 10)
          .sort((x, y) => Math.abs(x.valor - total) - Math.abs(y.valor - total) || Math.abs(dias(x.data)) - Math.abs(dias(y.data)))[0];
        if (c) { usados.add(c.id); pg = { valor_pago: round(c.valor, 2), conta_id: null, data_pagamento: c.data, pelo_extrato: true }; }
      }
      out.push({
        id: `fatura__${g.cid}__${g.comp}`, origem: 'fatura', cartao_id: g.cid, competencia: g.comp,
        descricao: `Fatura ${cartao.nome} ${m}/${a}`, fornecedor: cartao.banco || '', categoria_id: null, valor: total,
        vencimento: venc, observacao: '', status: pg ? 'paga' : 'aberta',
        data_pagamento: pg?.data_pagamento ?? null, valor_pago: pg ? pg.valor_pago ?? total : null,
        conta_bancaria_id: pg?.conta_id ?? null, lancamento_id: vincs[chave] ?? null,
        ...(pg?.pelo_extrato ? { observacao: 'Paga: o pagamento aparece no extrato do cartão' } : {}),
      });
    }
    return out;
  }

  private situacao(c: any, h: string): string {
    if (c.status === 'paga') return c.lancamento_id ? 'conciliada' : 'paga';
    if (c.vencimento < h) return 'vencida';
    return c.vencimento === h ? 'hoje' : 'a_vencer';
  }

  private async todas() {
    await this.gerarRecorrencias();
    const est = await this.estimativas();
    const contas: any[] = await this.db.contaPagar.findMany();
    for (const c of contas) {
      c.origem = c.recorrencia_id ? 'recorrente' : c.grupo_id ? 'parcelada' : 'avulsa';
      if (c.status !== 'paga' && c.valor_estimado && est[c.recorrencia_id] !== undefined) c.valor = est[c.recorrencia_id];
    }
    const h = hoje();
    const out = [...contas, ...(await this.faturas())];
    for (const c of out) c.situacao = this.situacao(c, h);
    return out;
  }

  @Get()
  async listar(@Query('status') status = 'abertas', @Query('inicio') inicio?: string, @Query('fim') fim?: string, @Query('busca') busca?: string) {
    let lista = await this.todas();
    const filtros: Record<string, string[]> = {
      abertas: ['vencida', 'hoje', 'a_vencer'], a_vencer: ['hoje', 'a_vencer'], vencidas: ['vencida'], pagas: ['paga', 'conciliada'],
    };
    if (filtros[status]) lista = lista.filter((c) => filtros[status].includes(c.situacao));
    if (inicio) lista = lista.filter((c) => c.vencimento >= inicio);
    if (fim) lista = lista.filter((c) => c.vencimento <= fim);
    if (busca) {
      const b = busca.toLowerCase().trim();
      lista = lista.filter((c) => c.descricao.toLowerCase().includes(b) || (c.fornecedor || '').toLowerCase().includes(b));
    }
    const cats = Object.fromEntries((await this.db.categoria.findMany({ select: { id: true, nome: true } })).map((c) => [c.id, c.nome]));
    const lids = lista.map((c) => c.lancamento_id).filter(Boolean);
    const lancs = Object.fromEntries((lids.length ? await this.db.lancamento.findMany({
      where: { id: { in: lids } }, select: { id: true, data: true, descricao: true, valor: true },
    }) : []).map((l) => [l.id, l]));
    const anexos = Object.fromEntries((await this.db.anexoContaPagar.groupBy({ by: ['conta_id'], _count: { _all: true } })).map((a) => [a.conta_id, a._count._all]));
    for (const c of lista) {
      c.anexos_qtd = anexos[c.id] || 0;
      c.categoria_nome = cats[c.categoria_id] || '';
      c.lancamento = lancs[c.lancamento_id] || null;
    }
    await this.sugerirDoExtrato(lista);
    lista.sort((a, b) => (a.vencimento < b.vencimento ? -1 : a.vencimento > b.vencimento ? 1 : a.descricao.localeCompare(b.descricao)));
    return lista;
  }

  /**
   * Pagar em 1 clique: para cada conta em aberto, procura no extrato bancário uma saída de mesmo valor
   * perto do vencimento (10 dias antes até 10 depois) que ainda não esteja ligada a nada.
   * Só lê: preenche c.sugestao_extrato = { id, data, descricao, valor, conta_id, conta_nome } ou null.
   * Cada saída é sugerida para uma conta só (a de vencimento mais perto).
   */
  private async sugerirDoExtrato(lista: any[]) {
    const abertas = lista.filter((c) => c.status !== 'paga');
    for (const c of lista) c.sugestao_extrato = null;
    if (!abertas.length) return;
    const JANELA = 10;
    const vencs = abertas.map((c) => c.vencimento).sort();
    const ini = isoData(somarDias(parseData(vencs[0]), -JANELA));
    const fim = isoData(somarDias(parseData(vencs[vencs.length - 1]), JANELA));
    const lancs: any[] = await this.db.lancamento.findMany({
      where: { valor: { lt: 0 }, transf_par_id: null, data: { gte: ini, lte: fim } },
      select: { id: true, data: true, descricao: true, valor: true, conta_id: true }, orderBy: { data: 'asc' }, take: 5000,
    });
    if (!lancs.length) return;
    const usados = new Set((await this.db.contaPagar.findMany({ where: { lancamento_id: { not: null } }, select: { lancamento_id: true } })).map((c) => c.lancamento_id));
    for (const v of await this.db.vinculoFatura.findMany({ select: { lancamento_id: true } })) usados.add(v.lancamento_id);
    const contas = Object.fromEntries((await this.db.contaBancaria.findMany({ select: { id: true, nome: true } })).map((c) => [c.id, c.nome]));
    // pares possíveis (conta, saída), do mais perto do vencimento ao mais longe
    const pares: { c: any; l: any; d: number }[] = [];
    for (const c of abertas) {
      const ref = parseData(c.vencimento);
      for (const l of lancs) {
        if (usados.has(l.id) || Math.abs(Math.abs(l.valor) - c.valor) >= TOL) continue;
        const d = Math.abs(difDias(parseData(l.data), ref));
        if (d <= JANELA) pares.push({ c, l, d });
      }
    }
    pares.sort((a, b) => a.d - b.d);
    const tomadas = new Set<string>();
    for (const { c, l } of pares) {
      if (c.sugestao_extrato || tomadas.has(l.id)) continue;
      tomadas.add(l.id);
      c.sugestao_extrato = { id: l.id, data: l.data, descricao: l.descricao, valor: l.valor, conta_id: l.conta_id, conta_nome: contas[l.conta_id] || '' };
    }
  }

  @Get('resumo')
  async resumo() {
    const lista = await this.todas();
    const h = parseData(hoje());
    const hs = isoData(h);
    const mes = hs.slice(0, 7);
    const sete = isoData(somarDias(h, 7));
    const abertas = lista.filter((c) => c.status !== 'paga');
    const vencidas = abertas.filter((c) => c.vencimento < hs);
    const est = await this.estimativas();
    let fixo = 0;
    for (const rec of await this.db.recorrenciaPagar.findMany({ where: { status: 'ativa' } })) {
      const valor = rec.tipo_valor === 'variavel' ? est[rec.id] ?? rec.valor : rec.valor;
      fixo += valor / PASSO[rec.periodicidade];
    }
    return {
      vencidas_qtd: vencidas.length,
      vencidas_valor: round(soma(vencidas.map((c) => c.valor)), 2),
      vence_7_dias: round(soma(abertas.filter((c) => hs <= c.vencimento && c.vencimento <= sete).map((c) => c.valor)), 2),
      a_pagar_mes: round(soma(abertas.filter((c) => c.vencimento.slice(0, 7) === mes).map((c) => c.valor)), 2),
      pago_mes: round(soma(lista.filter((c) => c.status === 'paga' && (c.data_pagamento || '').slice(0, 7) === mes).map((c) => c.valor_pago || 0)), 2),
      fixo_mensal: round(fixo, 2),
    };
  }

  @Post()
  async criar(@Body() body: any) {
    const b = validar(ContaIn, body);
    const base = {
      descricao: b.descricao.trim(), fornecedor: (b.fornecedor || '').trim(), categoria_id: b.categoria_id || null,
      valor: round(b.valor, 2), observacao: (b.observacao || '').trim(),
    };
    const criado = agora();
    if (b.repeticao === 'recorrente') {
      const inicio = b.inicio || b.vencimento;
      if (b.termino && b.termino < inicio) throw erro(400, 'O término deve ser depois do início');
      const rec = {
        id: novoId(), ...base, periodicidade: b.periodicidade, dia: b.dia, tipo_valor: b.tipo_valor, inicio, termino: b.termino || null,
        ajuste: b.ajuste, status: 'ativa', excluidas: [], criado_em: criado,
      };
      await this.db.recorrenciaPagar.create({ data: rec });
      await this.gerarRecorrencias();
      return { recorrencia_id: rec.id };
    }
    const venc = parseData(b.vencimento);
    const n = b.repeticao === 'parcelada' ? b.parcelas : 1;
    const grupo = n > 1 ? novoId() : null;
    const centavos = Math.round(b.valor * 100);
    const parte = Math.floor(centavos / n);
    const docs = [];
    for (let i = 0; i < n; i++) {
      const [a, m] = somarMeses(venc.getUTCFullYear(), venc.getUTCMonth() + 1, i);
      const v = i === n - 1 ? centavos - parte * (n - 1) : parte;
      docs.push({
        id: novoId(), ...base, valor: n > 1 ? v / 100 : base.valor, descricao: n > 1 ? `${base.descricao} (${i + 1}/${n})` : base.descricao,
        vencimento: isoData(diaNoMes(a, m, venc.getUTCDate())), grupo_id: grupo, parcela: i + 1, total_parcelas: n, status: 'aberta', criado_em: criado,
      });
    }
    await this.db.contaPagar.createMany({ data: docs });
    return { ids: docs.map((d) => d.id) };
  }

  @Put(':cid')
  async editar(@Param('cid') cid: string, @Body() body: any, @Query('escopo') escopo = 'esta') {
    if (cid.startsWith('fatura__')) throw erro(400, 'Faturas de cartão são editadas na aba Cartões');
    const b = validar(ContaIn, body);
    const c = await this.getConta(cid);
    const campos = { descricao: b.descricao.trim(), fornecedor: (b.fornecedor || '').trim(), categoria_id: b.categoria_id || null, observacao: (b.observacao || '').trim() };
    if (escopo !== 'proximas' || !c.recorrencia_id) {
      const upd: any = { ...campos, vencimento: b.vencimento };
      if (c.status !== 'paga') Object.assign(upd, { valor: round(b.valor, 2), valor_estimado: false });
      await this.db.contaPagar.update({ where: { id: cid }, data: upd });
      return { ok: true };
    }
    const rec = await this.db.recorrenciaPagar.findUnique({ where: { id: c.recorrencia_id } });
    if (!rec) throw erro(404, 'Recorrência não encontrada');
    if (b.termino && b.termino < rec.inicio) throw erro(400, 'O término deve ser depois do início');
    await this.db.recorrenciaPagar.update({
      where: { id: rec.id },
      data: { ...campos, valor: round(b.valor, 2), tipo_valor: b.tipo_valor, dia: b.dia, ajuste: b.ajuste, termino: b.termino || null },
    });
    const futuras = await this.db.contaPagar.findMany({ where: { recorrencia_id: rec.id, status: { not: 'paga' }, competencia: { gte: c.competencia } } });
    for (const f of futuras) {
      const [ano, mes] = f.competencia.split('-').map(Number);
      const base = diaNoMes(ano, mes, b.dia);
      if (b.termino && base > parseData(b.termino)) {
        await this.apagarContas({ id: f.id, status: { not: 'paga' } });
        continue;
      }
      await this.db.contaPagar.updateMany({
        where: { id: f.id, status: { not: 'paga' } },
        data: { ...campos, valor: round(b.valor, 2), valor_estimado: b.tipo_valor === 'variavel', vencimento: isoData(ajustar(base, b.ajuste)) },
      });
    }
    return { ok: true, atualizadas: futuras.length };
  }

  private async desvincularLanc(c: any) {
    if (!c.lancamento_id) return;
    if (c.tem_categoria_anterior) {
      await this.db.lancamento.updateMany({ where: { id: c.lancamento_id, categoria_id: c.categoria_aplicada }, data: { categoria_id: c.categoria_anterior } });
    }
    await this.db.contaPagar.update({
      where: { id: c.id }, data: { lancamento_id: null, tem_categoria_anterior: false, categoria_anterior: null, categoria_aplicada: null },
    });
  }

  @Delete(':cid')
  async excluir(@Param('cid') cid: string, @Query('escopo') escopo = 'esta') {
    if (cid.startsWith('fatura__')) throw erro(400, 'Faturas de cartão são excluídas na aba Cartões');
    const c = await this.getConta(cid);
    if (escopo !== 'proximas' || !c.recorrencia_id) {
      await this.desvincularLanc(c);
      await this.apagarContas({ id: cid });
      if (c.recorrencia_id) {
        const rec = await this.db.recorrenciaPagar.findUnique({ where: { id: c.recorrencia_id } });
        const exc: string[] = (rec?.excluidas as any) || [];
        if (rec && !exc.includes(c.competencia)) {
          await this.db.recorrenciaPagar.update({ where: { id: rec.id }, data: { excluidas: [...exc, c.competencia] } });
        }
      }
      return { ok: true };
    }
    const [ano, mes] = c.competencia.split('-').map(Number);
    const termino = isoData(somarDias(new Date(Date.UTC(ano, mes - 1, 1)), -1));
    await this.db.recorrenciaPagar.update({ where: { id: c.recorrencia_id }, data: { termino, status: 'encerrada' } });
    const qtd = await this.apagarContas({ recorrencia_id: c.recorrencia_id, status: { not: 'paga' }, competencia: { gte: c.competencia } });
    return { ok: true, excluidas: qtd };
  }

  // ---------- pagamento e conciliação ----------
  private async lancLivre(lancamentoId: string, cid: string) {
    const lanc = await this.db.lancamento.findUnique({ where: { id: lancamentoId } });
    if (!lanc || lanc.valor >= 0) throw erro(400, 'Escolha uma saída do extrato bancário');
    const outra = await this.db.contaPagar.findFirst({ where: { lancamento_id: lancamentoId, id: { not: cid } } });
    if (outra) throw erro(409, `Este lançamento já está vinculado à conta "${outra.descricao}"`);
    const fat = await this.db.vinculoFatura.findFirst({ where: { lancamento_id: lancamentoId } });
    if (fat && `fatura__${fat.cartao_id}__${fat.competencia}` !== cid) throw erro(409, 'Este lançamento já está vinculado a uma fatura de cartão');
    return lanc;
  }

  private async vincularLanc(cid: string, lancamentoId: string) {
    const lanc = await this.lancLivre(lancamentoId, cid);
    if (cid.startsWith('fatura__')) {
      const [cartaoId, comp] = separarFatura(cid);
      await this.db.vinculoFatura.upsert({
        where: { cartao_id_competencia: { cartao_id: cartaoId, competencia: comp } },
        create: { cartao_id: cartaoId, competencia: comp, lancamento_id: lancamentoId, vinculado_em: agora() },
        update: { lancamento_id: lancamentoId, vinculado_em: agora() },
      });
      return;
    }
    const c = await this.getConta(cid);
    if (c.status !== 'paga') throw erro(400, 'Pague a conta antes de vincular ao extrato');
    await this.desvincularLanc(c);
    const upd: any = { lancamento_id: lancamentoId };
    const aplicar = !!(c.categoria_id && !lanc.transf_par_id);
    if (aplicar) Object.assign(upd, { tem_categoria_anterior: true, categoria_anterior: lanc.categoria_id, categoria_aplicada: c.categoria_id });
    try {
      await this.db.contaPagar.update({ where: { id: cid }, data: upd });
    } catch (e) {
      if (ehDuplicado(e)) throw erro(409, 'Este lançamento acabou de ser vinculado a outra conta');
      throw e;
    }
    if (aplicar) await this.db.lancamento.update({ where: { id: lancamentoId }, data: { categoria_id: c.categoria_id, categoria_auto: false } });
  }

  @Post(':cid/pagar')
  async pagar(@Param('cid') cid: string, @Body() body: any) {
    const b = validar(PagarIn, body);
    if (cid.startsWith('fatura__')) {
      const [cartaoId, comp] = separarFatura(cid);
      if ((await this.faturasPagas())[`${cartaoId}|${comp}`]) throw erro(400, 'Esta fatura já está paga');
      await this.db.parcelaCartao.updateMany({ where: { cartao_id: cartaoId, competencia: comp, paga: false }, data: { paga: true, data_pagamento: b.data_pagamento } });
      const dados: any = { valor_pago: round(b.valor_pago, 2), conta_id: b.conta_id || null, data_pagamento: b.data_pagamento };
      await this.db.pagamentoFatura.upsert({
        where: { cartao_id_competencia: { cartao_id: cartaoId, competencia: comp } },
        create: { cartao_id: cartaoId, competencia: comp, ...dados },
        update: dados,
      });
    } else {
      const r = await this.db.contaPagar.updateMany({
        where: { id: cid, status: { not: 'paga' } },
        data: { status: 'paga', data_pagamento: b.data_pagamento, valor_pago: round(b.valor_pago, 2), conta_bancaria_id: b.conta_id || null },
      });
      if (r.count === 0) {
        await this.getConta(cid);
        throw erro(400, 'Esta conta já está paga');
      }
    }
    if (b.lancamento_id) {
      try {
        await this.vincularLanc(cid, b.lancamento_id);
      } catch (e) {
        if (e instanceof HttpException) return { ok: true, aviso: `Pagamento registrado, mas o vínculo não foi feito: ${e.message}` };
        throw e;
      }
    }
    return { ok: true };
  }

  @Post(':cid/desfazer')
  async desfazer(@Param('cid') cid: string) {
    if (cid.startsWith('fatura__')) {
      const [cartaoId, comp] = separarFatura(cid);
      await this.db.parcelaCartao.updateMany({ where: { cartao_id: cartaoId, competencia: comp }, data: { paga: false, data_pagamento: null } });
      await this.db.vinculoFatura.deleteMany({ where: { cartao_id: cartaoId, competencia: comp } });
      await this.db.pagamentoFatura.deleteMany({ where: { cartao_id: cartaoId, competencia: comp } });
      return { ok: true };
    }
    const c = await this.getConta(cid);
    await this.desvincularLanc(c);
    await this.db.contaPagar.update({ where: { id: cid }, data: { status: 'aberta', data_pagamento: null, valor_pago: null, conta_bancaria_id: null } });
    return { ok: true };
  }

  @Get(':cid/saidas')
  async saidas(@Param('cid') cid: string, @Query('data') data: string, @Query('valor') valorTxt: string) {
    if (!data) throw erro(422, 'Informe a data');
    const valor = Number(valorTxt) || 0;
    const ref = parseData(data);
    const lancs: any[] = await this.db.lancamento.findMany({
      where: { valor: { lt: 0 }, transf_par_id: null, data: { gte: isoData(somarDias(ref, -30)), lte: isoData(somarDias(ref, 30)) } },
      select: { id: true, data: true, descricao: true, documento: true, valor: true, conta_id: true }, orderBy: { data: 'desc' }, take: 3000,
    });
    const usados = new Set((await this.db.contaPagar.findMany({ where: { lancamento_id: { not: null }, id: { not: cid } }, select: { lancamento_id: true } })).map((c) => c.lancamento_id));
    for (const v of await this.db.vinculoFatura.findMany()) {
      if (`fatura__${v.cartao_id}__${v.competencia}` !== cid) usados.add(v.lancamento_id);
    }
    const contas = Object.fromEntries((await this.db.contaBancaria.findMany({ select: { id: true, nome: true } })).map((c) => [c.id, c.nome]));
    const out = [];
    for (const l of lancs) {
      if (usados.has(l.id)) continue;
      l.conta_nome = contas[l.conta_id] || '';
      l.sugerido = Math.abs(Math.abs(l.valor) - valor) < TOL && Math.abs(difDias(parseData(l.data), ref)) <= 3;
      out.push(l);
    }
    out.sort((a, b) => Number(!a.sugerido) - Number(!b.sugerido) || Math.abs(difDias(parseData(a.data), ref)) - Math.abs(difDias(parseData(b.data), ref)));
    return out;
  }

  @Post(':cid/vincular')
  async vincular(@Param('cid') cid: string, @Body() body: any) {
    const { lancamento_id } = validar(VincularIn, body);
    if (cid.startsWith('fatura__')) {
      const [cartaoId, comp] = separarFatura(cid);
      if (!(await this.faturasPagas())[`${cartaoId}|${comp}`]) {
        throw erro(400, 'Pague a fatura antes de vincular ao extrato');
      }
    }
    await this.vincularLanc(cid, lancamento_id);
    return { ok: true };
  }

  @Delete(':cid/vincular')
  async desvincular(@Param('cid') cid: string) {
    if (cid.startsWith('fatura__')) {
      const [cartaoId, comp] = separarFatura(cid);
      await this.db.vinculoFatura.deleteMany({ where: { cartao_id: cartaoId, competencia: comp } });
      return { ok: true };
    }
    await this.desvincularLanc(await this.getConta(cid));
    return { ok: true };
  }

  // ---------- anexos (PDF) ----------
  @Get(':cid/anexos')
  anexos(@Param('cid') cid: string) {
    return this.db.anexoContaPagar.findMany({
      where: { conta_id: cid }, orderBy: { criado_em: 'asc' },
      select: { id: true, conta_id: true, tipo: true, nome: true, tamanho: true, criado_em: true },
    });
  }

  @Post(':cid/anexos')
  async anexar(@Param('cid') cid: string, @Body() body: any) {
    const b = validar(AnexoIn, body);
    if (!cid.startsWith('fatura__')) await this.getConta(cid);
    const { conteudo, nome } = lerPdf(b.base64, b.nome);
    const doc = { id: novoId(), conta_id: cid, tipo: b.tipo, nome, tamanho: conteudo.length, criado_em: agora() };
    await this.db.anexoContaPagar.create({ data: { ...doc, conteudo } });
    return doc;
  }

  @Get('anexos/:id')
  async abrirAnexo(@Param('id') id: string, @Query('baixar') baixar: string, @Res() res: any) {
    const a = await this.db.anexoContaPagar.findUnique({ where: { id } });
    if (!a) throw erro(404, 'Anexo não encontrado');
    enviarPdf(res, a.nome, a.conteudo, !!baixar);
  }

  @Delete('anexos/:id')
  async excluirAnexo(@Param('id') id: string) {
    const r = await this.db.anexoContaPagar.deleteMany({ where: { id } });
    if (!r.count) throw erro(404, 'Anexo não encontrado');
    return { ok: true };
  }

  // ---------- gestão de recorrências ----------
  @Get('recorrencias/lista')
  async recorrencias() {
    await this.gerarRecorrencias();
    const est = await this.estimativas();
    const h = hoje();
    const out = [];
    for (const rec of await this.db.recorrenciaPagar.findMany({ where: { status: { not: 'encerrada' } }, orderBy: { descricao: 'asc' } })) {
      const prox = await this.db.contaPagar.findFirst({
        where: { recorrencia_id: rec.id, status: { not: 'paga' }, vencimento: { gte: h } }, orderBy: { vencimento: 'asc' }, select: { vencimento: true },
      });
      out.push({ ...rec, proximo_vencimento: prox ? prox.vencimento : null, valor_previsto: rec.tipo_valor === 'variavel' ? est[rec.id] ?? rec.valor : rec.valor });
    }
    return out;
  }

  private async removerFuturas(recId: string) {
    await this.apagarContas({ recorrencia_id: recId, status: { not: 'paga' }, vencimento: { gt: hoje() } });
  }

  @Post('recorrencias/:rid/:acao')
  async acaoRecorrencia(@Param('rid') rid: string, @Param('acao') acao: string) {
    if (!['pausar', 'retomar', 'encerrar'].includes(acao)) throw erro(422, 'Ação inválida');
    const rec = await this.db.recorrenciaPagar.findUnique({ where: { id: rid } });
    if (!rec) throw erro(404, 'Recorrência não encontrada');
    if (acao === 'pausar') {
      await this.db.recorrenciaPagar.update({ where: { id: rid }, data: { status: 'pausada' } });
      await this.removerFuturas(rid);
    } else if (acao === 'retomar') {
      await this.db.recorrenciaPagar.update({ where: { id: rid }, data: { status: 'ativa', retomada_em: hoje() } });
      await this.gerarRecorrencias();
    } else {
      await this.db.recorrenciaPagar.update({ where: { id: rid }, data: { status: 'encerrada', termino: hoje() } });
      await this.removerFuturas(rid);
    }
    return { ok: true };
  }
}
