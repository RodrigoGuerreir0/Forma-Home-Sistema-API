import { Body, Controller, Get, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import JSZip from 'jszip';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../prisma.service';
import { agora, erro, hoje, novoId, round } from '../common/util';
import { parser } from '../fiscal/sefaz';
import { EstoqueVendasService } from '../estoque/estoque-vendas';

/**
 * Receita de vendas: NF-e de venda e de devolução emitidas pela empresa.
 * Os XMLs vêm da UpSeller (um ou vários .xml, ou .zip com os XMLs dentro).
 */
const CNPJ_EMPRESA_PADRAO = '64234783000150';
const CANAIS_CONHECIDOS: Record<string, string> = {
  '35635824000112': 'Shopee',
  '03007331000141': 'Mercado Livre',
};
const TIPOS: Record<string, string> = { venda: 'Venda', devolucao: 'Devolução', outra: 'Outra' };

const lista = (x: any): any[] => (x == null ? [] : Array.isArray(x) ? x : [x]);
const t = (x: any): string => (x == null ? '' : typeof x === 'object' ? String(x['#text'] ?? '') : String(x)).trim();
const n = (x: any): number => Number(t(x).replace(',', '.')) || 0;

function classificar(tpNF: string, finNFe: string, cfops: string[]): string {
  const c = cfops.filter(Boolean);
  if (finNFe === '4') return 'devolucao';
  if (tpNF === '0') {
    // entrada emitida pela própria empresa: devolução de venda (CFOP 1201/1202/2201/2202/1410/1411/2410/2411/1553/2553)
    return c.some((x) => /^[12](20[12]|41[01]|553)$/.test(x)) ? 'devolucao' : 'outra';
  }
  if (finNFe !== '1') return 'outra';
  return c.length === 0 || c.some((x) => /^[567](1|4)\d\d$/.test(x)) ? 'venda' : 'outra';
}

/** CNPJ da instituição de pagamento (cartão/pix) informada na nota: ajuda a descobrir o canal quando falta o intermediador. */
function pagamentoCnpj(inf: any): string {
  for (const p of lista(inf?.pag?.detPag)) {
    const c = t(p.card?.CNPJ) || t(p.CNPJPag);
    if (c) return c.slice(0, 14);
  }
  return '';
}

/** Nota de estorno ("Estorno de NF-e não cancelada no prazo legal"): anula a nota referenciada. */
const ehEstorno = (x: any) => x.finalidade === '3' && /estorno/i.test(x.natureza) && !!x.chave_referenciada;

type Lida = { nota?: any; itens?: any[]; cancelada?: string; motivo?: string };

export function lerXml(xml: string, cnpjEmpresa: string): Lida {
  let x: any;
  try { x = parser.parse(xml); } catch { return { motivo: 'invalido' }; }
  // evento de cancelamento
  const ev = x?.procEventoNFe?.evento?.infEvento || x?.evento?.infEvento;
  if (ev) {
    if (t(ev.tpEvento) === '110111') return { cancelada: t(ev.chNFe) };
    return { motivo: 'evento' };
  }
  const inf = x?.nfeProc?.NFe?.infNFe || x?.NFe?.infNFe;
  if (!inf) return { motivo: 'invalido' };
  const chave = (t(inf['@_Id']) || '').replace(/^NFe/, '');
  const emit = t(inf.emit?.CNPJ) || t(inf.emit?.CPF);
  if (emit !== cnpjEmpresa) return { motivo: 'outro_emitente' };
  const prot = x?.nfeProc?.protNFe?.infProt;
  const cStat = t(prot?.cStat);
  const dets = lista(inf.det);
  const cfops = dets.map((d) => t(d.prod?.CFOP));
  const tot = inf.total?.ICMSTot || {};
  const ide = inf.ide || {};
  const dest = inf.dest || {};
  const tipo = classificar(t(ide.tpNF), t(ide.finNFe), cfops);
  const ref = lista(ide.NFref).map((r) => t(r.refNFe)).find(Boolean) || '';
  const impostos = n(tot.vICMS) + n(tot.vST) + n(tot.vIPI) + n(tot.vPIS) + n(tot.vCOFINS) + n(tot.vFCPUFDest) + n(tot.vICMSUFDest);
  const id = novoId();
  return {
    nota: {
      id, chave, numero: t(ide.nNF), serie: t(ide.serie), data_emissao: (t(ide.dhEmi) || t(ide.dEmi)).slice(0, 10), tipo,
      natureza: t(ide.natOp).slice(0, 120), finalidade: t(ide.finNFe), entrada_saida: t(ide.tpNF),
      cliente_nome: t(dest.xNome).slice(0, 255), cliente_doc: (t(dest.CNPJ) || t(dest.CPF)).slice(0, 14),
      uf: t(dest.enderDest?.UF).slice(0, 2), cidade: t(dest.enderDest?.xMun).slice(0, 80),
      valor_total: round(n(tot.vNF), 2), valor_produtos: round(n(tot.vProd), 2), frete: round(n(tot.vFrete), 2), desconto: round(n(tot.vDesc), 2),
      impostos: round(impostos, 2),
      intermediador_cnpj: t(inf.infIntermed?.CNPJ).slice(0, 14),
      pagamento_cnpj: pagamentoCnpj(inf), canal_cnpj: t(inf.infIntermed?.CNPJ).slice(0, 14), canal_origem: t(inf.infIntermed?.CNPJ) ? 'nota' : '',
      pedido: (t(inf.infIntermed?.idCadIntTran) || t(inf.compra?.xPed)).slice(0, 80),
      chave_referenciada: ref.slice(0, 44), qtd_itens: round(dets.reduce((a, d) => a + n(d.prod?.qCom), 0), 4),
      situacao: cStat && !['100', '150'].includes(cStat) ? (['101', '151', '135'].includes(cStat) ? 'cancelada' : 'denegada') : 'autorizada',
      xml, criado_em: agora(),
    },
    itens: dets.map((d) => ({
      id: novoId(), nota_id: id, codigo: t(d.prod?.cProd).slice(0, 60), descricao: t(d.prod?.xProd).slice(0, 255), ncm: t(d.prod?.NCM).slice(0, 10),
      cfop: t(d.prod?.CFOP).slice(0, 4), quantidade: n(d.prod?.qCom), valor_total: round(n(d.prod?.vProd) - n(d.prod?.vDesc), 2),
    })),
  };
}

/**
 * Período anterior de mesmo tamanho, para comparar.
 * Começando no dia 1: volta o mesmo número de meses (1 a 21/dez compara com 1 a 21/nov; o ano todo com o ano anterior).
 * Senão: os mesmos N dias logo antes do início.
 */
export function periodoAnterior(inicio?: string, fim?: string): { inicio: string; fim: string } | null {
  if (!inicio || !fim || fim < inicio || !/^\d{4}-\d{2}-\d{2}$/.test(inicio) || !/^\d{4}-\d{2}-\d{2}$/.test(fim)) return null;
  const iso = (x: Date) => x.toISOString().slice(0, 10);
  const ultimoDia = (a: number, m0: number) => new Date(Date.UTC(a, m0 + 1, 0)).getUTCDate();
  const [ai, mi, di] = inicio.split('-').map(Number);
  const [af, mf, df] = fim.split('-').map(Number);
  if (di === 1) {
    const meses = (af - ai) * 12 + (mf - mi) + 1;
    const ini = new Date(Date.UTC(ai, mi - 1 - meses, 1, 12));
    const baseFim = new Date(Date.UTC(af, mf - 1 - meses, 1, 12));
    const ult = ultimoDia(baseFim.getUTCFullYear(), baseFim.getUTCMonth());
    const dia = df === ultimoDia(af, mf - 1) ? ult : Math.min(df, ult);
    baseFim.setUTCDate(dia);
    return { inicio: iso(ini), fim: iso(baseFim) };
  }
  const dias = Math.round((Date.parse(fim + 'T12:00:00Z') - Date.parse(inicio + 'T12:00:00Z')) / 86400000) + 1;
  const f = new Date(inicio + 'T12:00:00Z');
  f.setUTCDate(f.getUTCDate() - 1);
  const i = new Date(f);
  i.setUTCDate(i.getUTCDate() - dias + 1);
  return { inicio: iso(i), fim: iso(f) };
}

/**
 * Soma das vendas autorizadas por produto (descrição do item na nota), maiores primeiro.
 * Filtro opcional por período e canal ("direta" = sem marketplace). Pode ser usada por outros módulos.
 */
export async function vendasPorProduto(db: any, f: { inicio?: string; fim?: string; canal?: string } = {}, limite = 10) {
  const conds: string[] = ["n.situacao = 'autorizada'", "n.tipo = 'venda'"];
  const params: any[] = [];
  if (f.inicio) { conds.push('n.data_emissao >= ?'); params.push(f.inicio); }
  if (f.fim) { conds.push('n.data_emissao <= ?'); params.push(f.fim); }
  if (f.canal !== undefined && f.canal !== '' && f.canal !== 'todos') { conds.push('n.canal_cnpj = ?'); params.push(f.canal === 'direta' ? '' : f.canal); }
  const lim = Math.max(1, Math.min(1000, Math.floor(Number(limite) || 10)));
  const linhas: any[] = await db.$queryRawUnsafe(
    `SELECT i.descricao AS nome, SUM(i.quantidade) AS quantidade, SUM(i.valor_total) AS valor
       FROM notas_venda_itens i JOIN notas_venda n ON n.id = i.nota_id
      WHERE ${conds.join(' AND ')}
      GROUP BY i.descricao ORDER BY valor DESC LIMIT ${lim}`, ...params);
  return linhas.map((p: any) => ({ nome: p.nome, quantidade: Number(p.quantidade), valor: round(Number(p.valor), 2) }));
}

@Controller('api/vendas')
export class VendasController {
  constructor(private readonly prisma: PrismaService, private readonly estoqueVendas: EstoqueVendasService) {}
  private get db(): any { return this.prisma as any; }

  private async cnpjEmpresa(): Promise<string> {
    const c = await this.db.configFiscal.findUnique({ where: { id: 'principal' } }).catch(() => null);
    return c?.cnpj || CNPJ_EMPRESA_PADRAO;
  }

  private async canais(): Promise<Map<string, string>> {
    const m = new Map(Object.entries(CANAIS_CONHECIDOS));
    for (const c of await this.db.canalVenda.findMany()) m.set(c.cnpj, c.nome);
    return m;
  }
  private nomeCanal(canais: Map<string, string>, cnpj: string) {
    if (!cnpj) return 'Venda direta / sem marketplace';
    return canais.get(cnpj) || `Intermediador ${cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')}`;
  }

  // ---------- importação ----------
  /** Recebe o arquivo puro (corpo binário): .xml ou .zip (pode ter pastas e zips dentro). */
  @Post('importar')
  async importar(@Req() req: any, @Query('nome') nome = '') {
    const buf: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
    if (!buf.length) throw erro(400, 'Arquivo vazio.');
    const xmls: string[] = [];
    const ehZip = buf[0] === 0x50 && buf[1] === 0x4b;
    const abrirZip = async (b: Buffer | Uint8Array, nivel: number) => {
      const zip = await JSZip.loadAsync(b);
      for (const f of Object.values(zip.files)) {
        if (f.dir) continue;
        const nomeF = f.name.toLowerCase();
        if (nomeF.endsWith('.xml')) xmls.push(await f.async('string'));
        else if (nomeF.endsWith('.zip') && nivel < 3) await abrirZip(await f.async('uint8array'), nivel + 1);
      }
    };
    if (ehZip) await abrirZip(buf, 0);
    else xmls.push(buf.toString('utf8'));
    if (!xmls.length) throw erro(400, `Nenhum XML encontrado em ${nome || 'arquivo'}.`);

    const cnpj = await this.cnpjEmpresa();
    const cont = { lidas: xmls.length, novas: 0, repetidas: 0, canceladas: 0, outro_emitente: 0, invalidos: 0, vendas: 0, devolucoes: 0, outras: 0 };
    const notas: any[] = [];
    const itens: any[] = [];
    const cancelar = new Set<string>();
    const vistas = new Set<string>();
    for (const xml of xmls) {
      const r = lerXml(xml.replace(/^﻿/, ''), cnpj);
      if (r.cancelada) { cancelar.add(r.cancelada); continue; }
      if (r.motivo === 'outro_emitente') { cont.outro_emitente++; continue; }
      if (!r.nota) { if (r.motivo !== 'evento') cont.invalidos++; continue; }
      if (vistas.has(r.nota.chave)) { cont.repetidas++; continue; }
      vistas.add(r.nota.chave);
      notas.push(r.nota);
      itens.push(...r.itens!);
    }
    // já existentes
    const existentes = new Set<string>();
    const chaves = notas.map((x) => x.chave);
    for (let i = 0; i < chaves.length; i += 1000) {
      for (const e of await this.db.notaVenda.findMany({ where: { chave: { in: chaves.slice(i, i + 1000) } }, select: { chave: true } })) existentes.add(e.chave);
    }
    const novas = notas.filter((x) => !existentes.has(x.chave));
    cont.repetidas += notas.length - novas.length;
    const idsNovas = new Set(novas.map((x) => x.id));
    const itensNovos = itens.filter((i) => idsNovas.has(i.nota_id));
    for (let i = 0; i < novas.length; i += 100) await this.db.notaVenda.createMany({ data: novas.slice(i, i + 100) });
    for (let i = 0; i < itensNovos.length; i += 1000) await this.db.notaVendaItem.createMany({ data: itensNovos.slice(i, i + 1000) });
    cont.novas = novas.length;
    for (const x of novas) cont[x.tipo === 'venda' ? 'vendas' : x.tipo === 'devolucao' ? 'devolucoes' : 'outras']++;

    // cancelamentos (inclusive os que chegaram antes)
    const pendentes = (await this.db.cancelamentoVenda.findMany()).map((c: any) => c.chave);
    const todasCanc = [...new Set([...cancelar, ...pendentes])];
    if (todasCanc.length) {
      const r = await this.db.notaVenda.updateMany({ where: { chave: { in: todasCanc }, situacao: { not: 'cancelada' } }, data: { situacao: 'cancelada' } });
      cont.canceladas = r.count;
      const achadas = new Set((await this.db.notaVenda.findMany({ where: { chave: { in: todasCanc } }, select: { chave: true } })).map((x: any) => x.chave));
      const sobra = [...cancelar].filter((c) => !achadas.has(c));
      if (sobra.length) await this.db.cancelamentoVenda.createMany({ data: sobra.map((c) => ({ chave: c, criado_em: agora() })), skipDuplicates: true });
      if (achadas.size) await this.db.cancelamentoVenda.deleteMany({ where: { chave: { in: [...achadas] as string[] } } });
    }
    await this.ajustarCanais();
    const est = await this.estoqueVendas.processar().catch(() => null);
    return { ...cont, estoque: est };
  }

  // ---------- canal e estornos ----------
  /**
   * 1) Notas de estorno anulam a nota referenciada (situação "estornada", fora dos totais).
   * 2) Notas sem intermediador: o canal é deduzido pelo CNPJ do pagamento, quando esse CNPJ
   *    aparece (90% ou mais) sempre no mesmo canal nas outras notas. Canal escolhido à mão não é mexido.
   */
  private async ajustarCanais() {
    // completa o CNPJ do pagamento das notas importadas antes desta melhoria
    const antigas = await this.db.notaVenda.findMany({ where: { canal_origem: '', canal_cnpj: '', pagamento_cnpj: '' }, select: { id: true, xml: true, intermediador_cnpj: true } });
    for (const a of antigas) {
      let pag = '';
      try { const x = parser.parse(a.xml); pag = pagamentoCnpj(x?.nfeProc?.NFe?.infNFe || x?.NFe?.infNFe); } catch { /* ignora */ }
      await this.db.notaVenda.update({
        where: { id: a.id },
        data: a.intermediador_cnpj ? { pagamento_cnpj: pag, canal_cnpj: a.intermediador_cnpj, canal_origem: 'nota' } : { pagamento_cnpj: pag || '-' },
      });
    }

    const estornos = await this.db.notaVenda.findMany({ where: { finalidade: '3', chave_referenciada: { not: '' } }, select: { natureza: true, finalidade: true, chave_referenciada: true } });
    const alvo = estornos.filter(ehEstorno).map((e: any) => e.chave_referenciada);
    if (alvo.length) await this.db.notaVenda.updateMany({ where: { chave: { in: alvo }, situacao: 'autorizada' }, data: { situacao: 'estornada' } });

    const grupos = await this.db.notaVenda.groupBy({ by: ['pagamento_cnpj', 'intermediador_cnpj'], where: { intermediador_cnpj: { not: '' }, pagamento_cnpj: { notIn: ['', '-'] } }, _count: { _all: true } });
    const porPag = new Map<string, { total: number; melhor: string; qtd: number }>();
    for (const g of grupos) {
      const atual = porPag.get(g.pagamento_cnpj) || { total: 0, melhor: '', qtd: 0 };
      atual.total += g._count._all;
      if (g._count._all > atual.qtd) { atual.melhor = g.intermediador_cnpj; atual.qtd = g._count._all; }
      porPag.set(g.pagamento_cnpj, atual);
    }
    for (const [pag, g] of porPag) {
      if (g.total < 10 || g.qtd / g.total < 0.9) continue;
      await this.db.notaVenda.updateMany({
        where: { intermediador_cnpj: '', pagamento_cnpj: pag, canal_origem: { in: ['', 'pagamento'] } },
        data: { canal_cnpj: g.melhor, canal_origem: 'pagamento' },
      });
    }
  }

  /** Define à mão o canal das notas sem intermediador que estão no filtro. */
  @Put('canal-lote')
  async canalLote(@Body() body: any) {
    const canal = String(body?.canal_cnpj ?? '').replace(/\D/g, '').slice(0, 14);
    const w = this.where(body?.filtro || {});
    const r = await this.db.notaVenda.updateMany({
      where: { ...w, intermediador_cnpj: '' },
      data: canal ? { canal_cnpj: canal, canal_origem: 'manual' } : { canal_cnpj: '', canal_origem: '' },
    });
    if (!canal) await this.ajustarCanais();
    return { ok: true, alteradas: r.count };
  }

  // ---------- filtros ----------
  private where(q: any) {
    const w: any = {};
    if (q.inicio || q.fim) w.data_emissao = { ...(q.inicio ? { gte: q.inicio } : {}), ...(q.fim ? { lte: q.fim } : {}) };
    if (TIPOS[q.tipo]) w.tipo = q.tipo;
    if (q.situacao === 'autorizada') w.situacao = 'autorizada';
    if (q.situacao === 'cancelada') w.situacao = { in: ['cancelada', 'estornada', 'denegada'] };
    if (q.canal !== undefined && q.canal !== '' && q.canal !== 'todos') w.canal_cnpj = q.canal === 'direta' ? '' : q.canal;
    // estado de destino ("??" = sem UF, como no painel) e notas com um produto (descrição do item)
    if (q.uf) w.uf = q.uf === '??' ? '' : String(q.uf).slice(0, 2).toUpperCase();
    if (q.produto) w.itens = { some: { descricao: String(q.produto).slice(0, 255) } };
    if (q.busca) {
      const b = String(q.busca).trim();
      const d = b.replace(/\D/g, '');
      w.OR = [{ cliente_nome: { contains: b } }, { numero: { contains: b } }, { pedido: { contains: b } }, ...(d.length >= 4 ? [{ cliente_doc: { contains: d } }, { chave: { contains: d } }] : [])];
    }
    return w;
  }

  // ---------- painel ----------
  private ajustado = false;

  /** Totais de um conjunto de notas (já filtradas por período e canal). */
  private totais(notas: any[]) {
    const soma = (xs: any[], k = 'valor_total') => round(xs.reduce((a, x) => a + (x[k] || 0), 0), 2);
    const ok = notas.filter((x: any) => x.situacao === 'autorizada');
    const vendas = ok.filter((x: any) => x.tipo === 'venda');
    const devol = ok.filter((x: any) => x.tipo === 'devolucao');
    const outras = ok.filter((x: any) => x.tipo === 'outra');
    const canceladas = notas.filter((x: any) => x.situacao !== 'autorizada');
    const totalVendas = soma(vendas);
    const totalDevol = soma(devol);
    return {
      vendas: { qtd: vendas.length, valor: totalVendas },
      devolucoes: { qtd: devol.length, valor: totalDevol },
      liquido: round(totalVendas - totalDevol, 2),
      ticket_medio: vendas.length ? round(totalVendas / vendas.length, 2) : 0,
      pecas: round(vendas.reduce((a: number, x: any) => a + (x.qtd_itens || 0), 0), 0),
      frete: soma(vendas, 'frete'),
      impostos: soma(vendas, 'impostos'),
      taxa_devolucao: totalVendas ? round((totalDevol / totalVendas) * 100, 1) : 0,
      canceladas: { qtd: canceladas.length, valor: soma(canceladas) },
      outras: { qtd: outras.length, valor: soma(outras) },
    };
  }

  /**
   * Painel. Filtros: inicio, fim e canal (CNPJ do canal ou "direta"). O canal filtra tudo, menos a lista de canais
   * (que continua mostrando todos para a pessoa poder trocar). "anterior" traz os totais do período anterior para comparar.
   */
  @Get('resumo')
  async resumo(@Query() q: any) {
    if (!this.ajustado) { this.ajustado = true; await this.ajustarCanais(); }
    const canais = await this.canais();
    const canal = q.canal && q.canal !== 'todos' ? String(q.canal) : '';
    const doCanal = (x: any) => !canal || (x.canal_cnpj || '') === (canal === 'direta' ? '' : canal);
    const sel = { id: true, tipo: true, situacao: true, data_emissao: true, valor_total: true, canal_cnpj: true, uf: true, qtd_itens: true, frete: true, desconto: true, impostos: true };
    const todas = await this.db.notaVenda.findMany({ where: this.where({ inicio: q.inicio, fim: q.fim }), select: sel });
    const notas = todas.filter(doCanal);
    const ok = notas.filter((x: any) => x.situacao === 'autorizada');
    const vendas = ok.filter((x: any) => x.tipo === 'venda');
    const soma = (xs: any[], k = 'valor_total') => round(xs.reduce((a, x) => a + (x[k] || 0), 0), 2);

    // por dia
    const dias = new Map<string, { data: string; vendas: number; devolucoes: number; qtd: number; pecas: number }>();
    if (q.inicio && q.fim && q.fim >= q.inicio) {
      const d = new Date(q.inicio + 'T12:00:00Z');
      const fim = new Date(q.fim + 'T12:00:00Z');
      for (let i = 0; d <= fim && i < 400; i++, d.setUTCDate(d.getUTCDate() + 1)) {
        const s = d.toISOString().slice(0, 10);
        dias.set(s, { data: s, vendas: 0, devolucoes: 0, qtd: 0, pecas: 0 });
      }
    }
    for (const x of ok) {
      const dd = dias.get(x.data_emissao) || { data: x.data_emissao, vendas: 0, devolucoes: 0, qtd: 0, pecas: 0 };
      if (x.tipo === 'venda') { dd.vendas = round(dd.vendas + x.valor_total, 2); dd.qtd++; dd.pecas = round(dd.pecas + (x.qtd_itens || 0), 0); }
      if (x.tipo === 'devolucao') dd.devolucoes = round(dd.devolucoes + x.valor_total, 2);
      dias.set(x.data_emissao, dd);
    }

    // por canal: sempre de todas as notas do período (a faixa de canais mostra todos)
    const porCanal = new Map<string, { cnpj: string; nome: string; qtd: number; valor: number; devolucoes: number }>();
    let semCanal = 0;
    for (const x of todas) {
      if (x.situacao !== 'autorizada' || x.tipo === 'outra') continue;
      const k = x.canal_cnpj || '';
      if (!k) semCanal++;
      const c = porCanal.get(k) || { cnpj: k, nome: this.nomeCanal(canais, k), qtd: 0, valor: 0, devolucoes: 0 };
      if (x.tipo === 'venda') { c.qtd++; c.valor = round(c.valor + x.valor_total, 2); } else c.devolucoes = round(c.devolucoes + x.valor_total, 2);
      porCanal.set(k, c);
    }

    // por UF
    const porUf = new Map<string, number>();
    for (const x of vendas) porUf.set(x.uf || '??', round((porUf.get(x.uf || '??') || 0) + x.valor_total, 2));

    // produtos mais vendidos
    const produtos = vendas.length ? await vendasPorProduto(this.db, { inicio: q.inicio, fim: q.fim, canal }, 10) : [];

    // últimos 12 meses (independente do período, mas respeita o canal)
    const base = (q.fim || hoje()).slice(0, 7);
    const meses: string[] = [];
    for (let i = 11; i >= 0; i--) {
      const [a, m] = base.split('-').map(Number);
      const dt = new Date(Date.UTC(a, m - 1 - i, 1));
      meses.push(dt.toISOString().slice(0, 7));
    }
    const doAno = await this.db.notaVenda.findMany({
      where: { ...this.where({ canal }), data_emissao: { gte: `${meses[0]}-01`, lte: `${meses[11]}-31` }, situacao: 'autorizada', tipo: { in: ['venda', 'devolucao'] } },
      select: { data_emissao: true, tipo: true, valor_total: true },
    });
    const porMes = meses.map((mes) => {
      const xs = doAno.filter((x: any) => x.data_emissao.startsWith(mes));
      const v = soma(xs.filter((x: any) => x.tipo === 'venda'));
      const d = soma(xs.filter((x: any) => x.tipo === 'devolucao'));
      return { mes, entradas: v, saidas: d, resultado: round(v - d, 2) };
    });

    // período anterior, para comparar
    const ant = periodoAnterior(q.inicio, q.fim);
    let anterior: any = null;
    if (ant) {
      const xs = await this.db.notaVenda.findMany({ where: this.where({ ...ant, canal }), select: sel });
      anterior = { ...ant, totais: this.totais(xs) };
    }

    return {
      total_notas: await this.db.notaVenda.count(),
      periodo: { inicio: q.inicio || null, fim: q.fim || null },
      canal: canal || null,
      totais: this.totais(notas),
      anterior,
      sem_canal: semCanal,
      por_dia: [...dias.values()].sort((a, b) => a.data.localeCompare(b.data)),
      por_mes: porMes,
      por_canal: [...porCanal.values()].sort((a, b) => b.valor - a.valor),
      por_uf: [...porUf.entries()].map(([uf, valor]) => ({ uf, valor })).sort((a, b) => b.valor - a.valor),
      produtos,
    };
  }

  // ---------- lista ----------
  /**
   * Notas do filtro, das mais recentes para as mais antigas, em páginas (offset + limite).
   * Na primeira página (offset 0) vêm também: contagem por tipo/situação (chips), totais por dia e
   * quantas notas do período estão sem canal. Cada nota traz os itens (para abrir na linha).
   */
  @Get('notas')
  async notas(@Query() q: any) {
    const canais = await this.canais();
    const w = this.where(q);
    const limite = Math.max(1, Math.min(Number(q.limite) || 300, 2000));
    const offset = Math.max(0, Math.floor(Number(q.offset) || 0));
    const primeira = offset === 0;
    const semChips = { ...q, tipo: undefined, situacao: undefined };
    const autorizadas = { AND: [w, { situacao: 'autorizada' }] };
    const [total, notas, soma, grupos, porDia, valorDia, semCanal] = await Promise.all([
      this.db.notaVenda.count({ where: w }),
      this.db.notaVenda.findMany({
        where: w, orderBy: [{ data_emissao: 'desc' }, { numero: 'desc' }], skip: offset, take: limite, omit: { xml: true },
        include: { itens: { select: { id: true, codigo: true, descricao: true, cfop: true, quantidade: true, valor_total: true } } },
      }),
      this.db.notaVenda.aggregate({ where: autorizadas, _sum: { valor_total: true } }),
      primeira ? this.db.notaVenda.groupBy({ by: ['tipo', 'situacao'], where: this.where(semChips), _count: { _all: true } }) : null,
      primeira ? this.db.notaVenda.groupBy({ by: ['data_emissao'], where: w, _count: { _all: true } }) : null,
      primeira ? this.db.notaVenda.groupBy({ by: ['data_emissao', 'tipo'], where: autorizadas, _sum: { valor_total: true } }) : null,
      primeira ? this.db.notaVenda.count({ where: { ...this.where({ inicio: q.inicio, fim: q.fim }), canal_cnpj: '', situacao: 'autorizada', tipo: { in: ['venda', 'devolucao'] } } }) : null,
    ]);
    let extras: any = {};
    if (primeira) {
      const cont = { todos: 0, venda: 0, devolucao: 0, outra: 0, autorizada: 0, cancelada: 0 };
      for (const g of grupos) {
        const k = g._count._all;
        cont.todos += k;
        if (g.tipo in cont) (cont as any)[g.tipo] += k;
        if (g.situacao === 'autorizada') cont.autorizada += k; else cont.cancelada += k;
      }
      const dias = new Map<string, { data: string; qtd: number; vendas: number; devolucoes: number }>();
      for (const g of porDia) dias.set(g.data_emissao, { data: g.data_emissao, qtd: g._count._all, vendas: 0, devolucoes: 0 });
      for (const g of valorDia) {
        const d = dias.get(g.data_emissao);
        if (!d) continue;
        if (g.tipo === 'venda') d.vendas = round(g._sum.valor_total || 0, 2);
        if (g.tipo === 'devolucao') d.devolucoes = round(g._sum.valor_total || 0, 2);
      }
      extras = { contagens: cont, dias: [...dias.values()].sort((a, b) => b.data.localeCompare(a.data)), sem_canal: semCanal };
    }
    return {
      total, valor: round(soma._sum.valor_total || 0, 2), offset, limite,
      ...extras,
      notas: notas.map((x: any) => ({ ...x, tipo_nome: TIPOS[x.tipo], canal: this.nomeCanal(canais, x.canal_cnpj), canal_deduzido: x.canal_origem === 'pagamento' || x.canal_origem === 'manual' })),
    };
  }

  @Get('notas/:id/xml')
  async xml(@Param('id') id: string, @Res() res: any) {
    const x = await this.db.notaVenda.findUnique({ where: { id } });
    if (!x) return res.status(404).json({ detail: 'Nota não encontrada.' });
    res.set({ 'Content-Type': 'application/xml; charset=utf-8', 'Content-Disposition': `attachment; filename="NFe${x.chave}.xml"` });
    res.send(x.xml);
  }

  // ---------- canais ----------
  @Get('canais')
  async listaCanais() {
    const canais = await this.canais();
    const usados = await this.db.notaVenda.groupBy({ by: ['canal_cnpj'], _count: { _all: true } });
    return usados.filter((u: any) => u.canal_cnpj).map((u: any) => ({
      cnpj: u.canal_cnpj, nome: canais.get(u.canal_cnpj) || '', notas: u._count._all,
    }));
  }

  @Put('canais/:cnpj')
  async nomearCanal(@Param('cnpj') cnpj: string, @Body() body: any) {
    const nome = String(body?.nome || '').trim().slice(0, 60);
    if (!nome) {
      await this.db.canalVenda.deleteMany({ where: { cnpj } });
      return { ok: true };
    }
    await this.db.canalVenda.upsert({ where: { cnpj }, create: { cnpj, nome }, update: { nome } });
    return { ok: true };
  }

  // ---------- exportar ----------
  @Get('exportar.zip')
  async exportar(@Query() q: any, @Res() res: any) {
    const canais = await this.canais();
    const notas = await this.db.notaVenda.findMany({ where: this.where(q), orderBy: [{ data_emissao: 'asc' }, { numero: 'asc' }] });
    if (!notas.length) return res.status(404).json({ detail: 'Nenhuma nota no filtro escolhido.' });
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Notas de venda');
    ws.columns = [
      { header: 'Data', key: 'data', width: 12 }, { header: 'Número', key: 'numero', width: 10 }, { header: 'Série', key: 'serie', width: 6 },
      { header: 'Tipo', key: 'tipo', width: 11 }, { header: 'Situação', key: 'situacao', width: 11 }, { header: 'Canal', key: 'canal', width: 22 },
      { header: 'Pedido', key: 'pedido', width: 22 }, { header: 'Cliente', key: 'cliente', width: 34 }, { header: 'CPF/CNPJ', key: 'doc', width: 16 },
      { header: 'UF', key: 'uf', width: 5 }, { header: 'Natureza', key: 'natureza', width: 28 }, { header: 'Produtos (R$)', key: 'prod', width: 13 },
      { header: 'Frete (R$)', key: 'frete', width: 11 }, { header: 'Desconto (R$)', key: 'desc', width: 12 }, { header: 'Total da nota (R$)', key: 'total', width: 15 },
      { header: 'Chave de acesso', key: 'chave', width: 48 }, { header: 'Nota referenciada', key: 'ref', width: 48 },
    ];
    for (const x of notas) {
      ws.addRow({
        data: x.data_emissao.split('-').reverse().join('/'), numero: x.numero, serie: x.serie, tipo: TIPOS[x.tipo], situacao: x.situacao,
        canal: this.nomeCanal(canais, x.canal_cnpj), pedido: x.pedido, cliente: x.cliente_nome, doc: x.cliente_doc, uf: x.uf,
        natureza: x.natureza, prod: x.valor_produtos, frete: x.frete, desc: x.desconto, total: x.valor_total, chave: x.chave, ref: x.chave_referenciada,
      });
    }
    ws.getRow(1).font = { bold: true };
    for (const k of ['prod', 'frete', 'desc', 'total']) ws.getColumn(k).numFmt = '#,##0.00';
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: 'A1', to: 'Q1' };
    const zip = new JSZip();
    zip.file('Notas de venda.xlsx', await wb.xlsx.writeBuffer());
    for (const x of notas) {
      const pasta = x.tipo === 'venda' ? 'Vendas' : x.tipo === 'devolucao' ? 'Devolucoes' : 'Outras';
      zip.file(`${x.situacao === 'autorizada' ? pasta : 'Canceladas'}/NFe${x.chave}.xml`, x.xml);
    }
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const nome = ['notas-de-venda', q.inicio, q.fim].filter(Boolean).join('_') + '.zip';
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${nome}"` });
    res.send(buf);
  }
}
