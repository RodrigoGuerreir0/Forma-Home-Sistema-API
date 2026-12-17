import { Controller, Get, Query, Res } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../prisma.service';
import { hoje, round } from '../common/util';

/**
 * Movimentações agrupadas por operação, painel de CMV e relatório Excel para a contabilidade.
 * CMV = custo das baixas de venda de produtos (insumos + mão de obra + corte) − insumos que voltaram em devoluções de venda.
 */
const NOMES_TIPO: Record<string, string> = {
  entrada_nf: 'Entrada (NF de compra)', baixa_manual: 'Baixa manual', ajuste: 'Ajuste', baixa_venda: 'Venda (NF)', devolucao_venda: 'Devolução de venda',
};
const NOMES_MOTIVO: Record<string, string> = {
  venda: 'Venda', perda: 'Perda', uso_interno: 'Uso interno', ajuste: 'Ajuste', devolucao_fornecedor: 'Devolução ao fornecedor',
  compra: 'Compra', estoque_inicial: 'Estoque inicial', devolucao_venda: 'Devolução de venda',
};
const COMP: Record<string, string> = { mao_de_obra: 'Mão de obra – montagem', corte_isopor: 'Corte do isopor' };

const mesesAte = (fim: string, n: number) => {
  const [a, m] = fim.slice(0, 7).split('-').map(Number);
  return Array.from({ length: n }, (_, i) => new Date(Date.UTC(a, m - 1 - (n - 1 - i), 1)).toISOString().slice(0, 7));
};
const dataBR = (d: string) => (d ? d.split('-').reverse().join('/') : '');

@Controller('api')
export class RelatoriosController {
  constructor(private readonly prisma: PrismaService) {}
  private get db(): any { return this.prisma as any; }

  private periodo(q: any) {
    const fim = q.fim || hoje();
    const inicio = q.inicio || `${fim.slice(0, 7)}-01`;
    return { inicio, fim };
  }

  private async nomes() {
    const [insumos, produtos] = await Promise.all([
      this.db.insumo.findMany({ select: { id: true, nome: true, unidade: true, grupo: true, estoque_atual: true, custo_medio: true } }),
      this.db.produto.findMany({ select: { id: true, nome: true, sku: true } }),
    ]);
    return { ins: new Map<string, any>(insumos.map((i: any) => [i.id, i])), prod: new Map<string, string>(produtos.map((p: any) => [p.id, p.nome])), sku: new Map<string, string>(produtos.map((p: any) => [p.id, p.sku])), insumos };
  }

  private async notas(movs: any[]) {
    const comp = [...new Set(movs.map((m) => m.nota_id).filter(Boolean))];
    const vend = [...new Set(movs.map((m) => m.nota_venda_id).filter(Boolean))];
    const [nc, nv] = await Promise.all([
      comp.length ? this.db.notaCompra.findMany({ where: { id: { in: comp } }, select: { id: true, numero: true, fornecedor: true, data_emissao: true, valor_total: true } }) : [],
      vend.length ? this.db.notaVenda.findMany({ where: { id: { in: vend } }, select: { id: true, numero: true, cliente_nome: true } }) : [],
    ]);
    return { compra: new Map<string, any>(nc.map((n: any) => [n.id, n])), venda: new Map<string, any>(nv.map((n: any) => [n.id, n])) };
  }

  // ---------- movimentações agrupadas ----------
  @Get('movimentacoes/operacoes')
  async operacoes(@Query() q: any) {
    const { inicio, fim } = this.periodo(q);
    const where: any = { data: { gte: inicio, lte: fim } };
    if (q.tipo && NOMES_TIPO[q.tipo]) where.tipo = q.tipo;
    const movs = await this.db.movimentacao.findMany({ where, orderBy: [{ data: 'desc' }, { criado_em: 'desc' }] });
    const { ins, prod } = await this.nomes();
    const notas = await this.notas(movs);
    const grupos = new Map<string, any>();
    for (const m of movs) {
      const k = m.lote_id || m.nota_id || m.id;
      let g = grupos.get(k);
      if (!g) {
        const nc = m.nota_id ? notas.compra.get(m.nota_id) : null;
        const nv = m.nota_venda_id ? notas.venda.get(m.nota_venda_id) : null;
        g = {
          id: k, data: m.data, tipo: m.tipo, tipo_nome: NOMES_TIPO[m.tipo] || m.tipo, motivo: m.motivo, motivo_nome: NOMES_MOTIVO[m.motivo] || m.motivo,
          documento: nc ? `NF ${nc.numero}` : nv ? `NF ${nv.numero}` : '', parceiro: nc ? nc.fornecedor : nv ? nv.cliente_nome : '',
          produtos: new Map<string, number>(), valor: 0, itens: [] as any[], criado_em: m.criado_em,
        };
        grupos.set(k, g);
      }
      if (m.produto_id && m.quantidade_produto != null) {
        const nome = prod.get(m.produto_id) || '(produto removido)';
        const chave = `${nome}|${m.quantidade_produto}`;
        g.produtos.set(chave, m.quantidade_produto);
      }
      g.valor += (m.quantidade >= 0 ? 1 : -1) * m.custo_total;
      const i = ins.get(m.insumo_id);
      g.itens.push({
        id: m.id, insumo: m.componente ? COMP[m.componente] || m.componente : i?.nome || '(insumo removido)', insumo_id: m.insumo_id,
        unidade: m.componente ? 'un' : m.unidade_original || i?.unidade || '', quantidade: m.quantidade, custo_unitario: m.custo_unitario, custo_total: m.custo_total,
      });
    }
    let lista = [...grupos.values()].map((g) => ({
      ...g, valor: round(g.valor, 2),
      produtos: [...g.produtos.entries()].map(([k, qtd]) => ({ nome: k.split('|')[0], quantidade: qtd })),
    }));
    if (q.insumo_id) lista = lista.filter((g) => g.itens.some((i: any) => i.insumo_id === q.insumo_id));
    if (q.busca) {
      const b = String(q.busca).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
      const s = (t: any) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
      lista = lista.filter((g) => [g.documento, g.parceiro, g.motivo_nome, ...g.produtos.map((p: any) => p.nome), ...g.itens.map((i: any) => i.insumo)].some((t) => s(t).includes(b)));
    }
    const resumo: Record<string, { qtd: number; valor: number }> = {};
    for (const g of lista) {
      const r = (resumo[g.tipo] ||= { qtd: 0, valor: 0 });
      r.qtd++;
      r.valor = round(r.valor + g.valor, 2);
    }
    const offset = Math.max(0, Number(q.offset) || 0);
    const limite = Math.min(Math.max(Number(q.limite) || 50, 1), 500);
    return { inicio, fim, total: lista.length, resumo, operacoes: lista.slice(offset, offset + limite) };
  }

  // ---------- painel de CMV ----------
  private async dadosCmv(inicio: string, fim: string) {
    const movs = await this.db.movimentacao.findMany({
      where: { data: { gte: inicio, lte: fim }, OR: [{ motivo: 'venda', produto_id: { not: null } }, { motivo: 'devolucao_venda' }, { motivo: 'perda' }, { motivo: 'uso_interno' }] },
      select: { data: true, motivo: true, tipo: true, insumo_id: true, produto_id: true, quantidade: true, quantidade_produto: true, custo_total: true, componente: true, lote_id: true, id: true, nota_venda_id: true },
    });
    return movs;
  }

  @Get('cmv/painel')
  async painel(@Query() q: any) {
    const { inicio, fim } = this.periodo(q);
    const { ins, prod, sku } = await this.nomes();
    const consumoIds = new Set([...ins.values()].filter((i: any) => i.grupo === 'uso_consumo').map((i: any) => i.id));
    const movs = await this.dadosCmv(inicio, fim);
    const venda = movs.filter((m: any) => m.motivo === 'venda');
    const devol = movs.filter((m: any) => m.motivo === 'devolucao_venda');
    const soma = (xs: any[]) => round(xs.reduce((a, m) => a + m.custo_total, 0), 2);
    const insumosCmv = soma(venda.filter((m: any) => !m.componente));
    const mao = soma(venda.filter((m: any) => m.componente === 'mao_de_obra'));
    const corte = soma(venda.filter((m: any) => m.componente === 'corte_isopor'));
    const devolvido = soma(devol);
    const cmv = round(insumosCmv + mao + corte - devolvido, 2);
    const perdas = soma(movs.filter((m: any) => m.motivo === 'perda' && !consumoIds.has(m.insumo_id)));
    const consumo = soma(movs.filter((m: any) => m.motivo !== 'venda' && m.motivo !== 'devolucao_venda' && consumoIds.has(m.insumo_id)));

    // unidades vendidas por produto (uma vez por item da operação)
    const unidades = new Map<string, number>();
    const vistos = new Set<string>();
    const custoProd = new Map<string, number>();
    for (const m of venda) {
      custoProd.set(m.produto_id, (custoProd.get(m.produto_id) || 0) + m.custo_total);
      const k = `${m.lote_id || m.id}|${m.produto_id}|${m.quantidade_produto}`;
      if (vistos.has(k)) continue;
      vistos.add(k);
      unidades.set(m.produto_id, (unidades.get(m.produto_id) || 0) + (m.quantidade_produto || 0));
    }
    // faturamento das notas que deram baixa (para a margem) e faturamento total do período
    const notasBaixa = await this.db.notaVenda.findMany({
      where: { tipo: 'venda', estoque_status: 'baixada', data_emissao: { gte: inicio, lte: fim } }, select: { id: true, valor_total: true },
    });
    const fatBaixa = round(notasBaixa.reduce((a: number, n: any) => a + n.valor_total, 0), 2);
    const fatTotal = round((await this.db.notaVenda.aggregate({ where: { tipo: 'venda', situacao: 'autorizada', data_emissao: { gte: inicio, lte: fim } }, _sum: { valor_total: true } }))._sum.valor_total || 0, 2);
    const cmvNotas = soma(venda.filter((m: any) => m.nota_venda_id));
    // receita por produto (itens das notas baixadas, pelo SKU ligado)
    const receitaProd = new Map<string, number>();
    if (notasBaixa.length) {
      const linhas: any[] = await this.db.$queryRawUnsafe(
        `SELECT s.produto_id AS produto_id, SUM(i.valor_total) AS valor
           FROM notas_venda_itens i JOIN notas_venda n ON n.id = i.nota_id JOIN produtos_skus s ON s.codigo = i.codigo
          WHERE n.tipo = 'venda' AND n.estoque_status = 'baixada' AND n.data_emissao >= ? AND n.data_emissao <= ?
          GROUP BY s.produto_id`, inicio, fim);
      for (const l of linhas) receitaProd.set(l.produto_id, round(Number(l.valor), 2));
    }
    const porProduto = [...custoProd.entries()].map(([pid, c]) => {
      const u = unidades.get(pid) || 0;
      const r = receitaProd.get(pid) || 0;
      return { produto_id: pid, nome: prod.get(pid) || '(produto removido)', sku: sku.get(pid) || '', unidades: u, cmv: round(c, 2), cmv_unitario: u ? round(c / u, 2) : 0, receita: r, margem: r ? round(((r - c) / r) * 100, 1) : null };
    }).sort((a, b) => b.cmv - a.cmv);

    const porInsumo = new Map<string, { insumo_id: string; nome: string; unidade: string; quantidade: number; valor: number }>();
    for (const m of venda.filter((x: any) => !x.componente && x.insumo_id)) {
      const i = ins.get(m.insumo_id);
      const g = porInsumo.get(m.insumo_id) || { insumo_id: m.insumo_id, nome: i?.nome || '?', unidade: i?.unidade || '', quantidade: 0, valor: 0 };
      g.quantidade += -m.quantidade;
      g.valor += m.custo_total;
      porInsumo.set(m.insumo_id, g);
    }

    // 12 meses
    const meses = mesesAte(fim, 12);
    const doAno = await this.dadosCmv(`${meses[0]}-01`, `${meses[11]}-31`);
    const porMes = meses.map((mes) => {
      const xs = doAno.filter((m: any) => m.data.startsWith(mes));
      const v = xs.filter((m: any) => m.motivo === 'venda').reduce((a: number, m: any) => a + m.custo_total, 0);
      const d = xs.filter((m: any) => m.motivo === 'devolucao_venda').reduce((a: number, m: any) => a + m.custo_total, 0);
      return { mes, cmv: round(v - d, 2), perdas: round(xs.filter((m: any) => m.motivo === 'perda' && !consumoIds.has(m.insumo_id)).reduce((a: number, m: any) => a + m.custo_total, 0), 2) };
    });
    const totalUnidades = [...unidades.values()].reduce((a, b) => a + b, 0);
    return {
      inicio, fim,
      totais: {
        cmv, insumos: insumosCmv, mao_de_obra: mao, corte_isopor: corte, devolucoes: devolvido, perdas, consumo,
        unidades: totalUnidades, cmv_medio: totalUnidades ? round(cmv / totalUnidades, 2) : 0,
        faturamento_total: fatTotal, faturamento_com_baixa: fatBaixa, cmv_notas: cmvNotas,
        margem_bruta: fatBaixa ? round(fatBaixa - cmvNotas, 2) : null,
        margem_percentual: fatBaixa ? round(((fatBaixa - cmvNotas) / fatBaixa) * 100, 1) : null,
        cmv_sobre_faturamento: fatBaixa ? round((cmvNotas / fatBaixa) * 100, 1) : null,
      },
      por_mes: porMes,
      por_produto: porProduto,
      por_insumo: [...porInsumo.values()].map((g) => ({ ...g, quantidade: round(g.quantidade, 3), valor: round(g.valor, 2) })).sort((a, b) => b.valor - a.valor),
    };
  }

  // ---------- relatório Excel para a contabilidade ----------
  @Get('relatorios/estoque.xlsx')
  async relatorio(@Query() q: any, @Res() res: any) {
    const { inicio, fim } = this.periodo(q);
    const cfg = await this.db.configFiscal.findUnique({ where: { id: 'principal' } }).catch(() => null);
    const razao = cfg?.titular ? String(cfg.titular).split(':')[0].trim() : '';
    const empresa = 'FORMA HOME';
    const cnpj = (cfg?.cnpj || '64234783000150').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
    const painel = await this.painel({ inicio, fim });
    const { ins, prod, insumos } = await this.nomes();
    const movsPeriodo = await this.db.movimentacao.findMany({ where: { data: { gte: inicio, lte: fim } }, orderBy: [{ data: 'asc' }, { criado_em: 'asc' }] });
    const depois = await this.db.movimentacao.groupBy({ by: ['insumo_id'], where: { data: { gt: fim }, insumo_id: { not: null } }, _sum: { quantidade: true } });
    const qtdDepois = new Map<string, number>(depois.map((d: any) => [d.insumo_id, d._sum.quantidade || 0]));
    const notas = await this.notas(movsPeriodo);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Gestão Forma Home';
    wb.created = new Date();
    const AZUL = 'FF1E3A5F';
    const CINZA = 'FFF1F5F9';
    const MOEDA = '"R$" #,##0.00;[Red]-"R$" #,##0.00';
    const QTD = '#,##0.###;[Red]-#,##0.###';
    const borda = { top: { style: 'thin', color: { argb: 'FFD9DEE5' } }, bottom: { style: 'thin', color: { argb: 'FFD9DEE5' } }, left: { style: 'thin', color: { argb: 'FFD9DEE5' } }, right: { style: 'thin', color: { argb: 'FFD9DEE5' } } } as any;

    const cabecalho = (ws: ExcelJS.Worksheet, titulo: string, ncol: number) => {
      ws.mergeCells(1, 1, 1, ncol);
      ws.getCell(1, 1).value = empresa;
      ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: AZUL } };
      ws.mergeCells(2, 1, 2, ncol);
      ws.getCell(2, 1).value = `${razao ? `${razao} · ` : ''}CNPJ ${cnpj}`;
      ws.getCell(2, 1).font = { size: 10, color: { argb: 'FF64748B' } };
      ws.mergeCells(3, 1, 3, ncol);
      ws.getCell(3, 1).value = `${titulo} — período de ${dataBR(inicio)} a ${dataBR(fim)}`;
      ws.getCell(3, 1).font = { bold: true, size: 12 };
      ws.mergeCells(4, 1, 4, ncol);
      ws.getCell(4, 1).value = `Gerado em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} pelo sistema Gestão Forma Home`;
      ws.getCell(4, 1).font = { size: 9, italic: true, color: { argb: 'FF94A3B8' } };
      ws.addRow([]);
    };
    const tabela = (ws: ExcelJS.Worksheet, colunas: { titulo: string; largura: number; fmt?: string }[], linhas: any[][], total?: any[]) => {
      const h = ws.addRow(colunas.map((c) => c.titulo));
      h.height = 30;
      h.eachCell((c) => {
        c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AZUL } };
        c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
        c.border = borda;
      });
      const primeira = h.number;
      colunas.forEach((c, i) => { ws.getColumn(i + 1).width = c.largura; });
      linhas.forEach((l, idx) => {
        const r = ws.addRow(l);
        r.eachCell({ includeEmpty: true }, (c, col) => {
          const f = colunas[col - 1]?.fmt;
          if (f) c.numFmt = f;
          c.border = borda;
          c.alignment = { vertical: 'middle', wrapText: !f };
          if (idx % 2 === 1) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
        });
      });
      if (total) {
        const t = ws.addRow(total);
        t.eachCell({ includeEmpty: true }, (c, col) => {
          const f = colunas[col - 1]?.fmt;
          if (f) c.numFmt = f;
          c.font = { bold: true };
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: CINZA } };
          c.border = { ...borda, top: { style: 'medium', color: { argb: AZUL } } };
        });
      }
      ws.views = [{ state: 'frozen', ySplit: primeira }];
      if (linhas.length) ws.autoFilter = { from: { row: primeira, column: 1 }, to: { row: primeira + linhas.length, column: colunas.length } };
    };
    const t = painel.totais;

    // 1) Inventário (kardex resumido) por insumo
    const porIns = new Map<string, any>();
    for (const i of insumos) porIns.set(i.id, { ent_q: 0, ent_v: 0, sai_q: 0, sai_v: 0, cmv_v: 0, perda_v: 0, outros_v: 0 });
    for (const m of movsPeriodo) {
      if (!m.insumo_id || !porIns.has(m.insumo_id)) continue;
      const g = porIns.get(m.insumo_id);
      const fator = m.fator_unidade ?? 1;
      const qn = m.quantidade * fator;
      if (qn >= 0) { g.ent_q += qn; g.ent_v += m.custo_total; } else {
        g.sai_q += -qn; g.sai_v += m.custo_total;
        if (m.motivo === 'venda') g.cmv_v += m.custo_total; else if (m.motivo === 'perda') g.perda_v += m.custo_total; else g.outros_v += m.custo_total;
      }
    }
    const inv = insumos.slice().sort((a: any, b: any) => (a.grupo || '').localeCompare(b.grupo || '') || a.nome.localeCompare(b.nome)).map((i: any) => {
      const g = porIns.get(i.id);
      const finalQ = i.estoque_atual - (qtdDepois.get(i.id) || 0);
      const finalV = finalQ * i.custo_medio;
      const iniQ = finalQ - g.ent_q + g.sai_q;
      const iniV = finalV - g.ent_v + g.sai_v;
      return [i.nome, i.grupo === 'uso_consumo' ? 'Uso e consumo' : 'Produção', i.unidade, round(iniQ, 3), round(iniV, 2), round(g.ent_q, 3), round(g.ent_v, 2),
        round(g.sai_q, 3), round(g.cmv_v, 2), round(g.perda_v, 2), round(g.outros_v, 2), round(finalQ, 3), round(finalV, 2), round(i.custo_medio, 4)];
    });
    const somaCol = (c: number) => round(inv.reduce((a: number, l: any[]) => a + (l[c] || 0), 0), 2);
    const prodInv = inv.filter((l: any[]) => l[1] === 'Produção');
    const somaProd = (c: number) => round(prodInv.reduce((a: number, l: any[]) => a + (l[c] || 0), 0), 2);

    // 0) Resumo
    const wr = wb.addWorksheet('Resumo', { properties: { tabColor: { argb: AZUL } } });
    cabecalho(wr, 'Relatório de Estoque e CMV', 3);
    wr.getColumn(1).width = 52; wr.getColumn(2).width = 20; wr.getColumn(3).width = 46;
    const secao = (titulo: string) => {
      const r = wr.addRow([titulo]);
      wr.mergeCells(r.number, 1, r.number, 3);
      r.getCell(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      r.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AZUL } };
    };
    const linha = (rot: string, v: number | null, obs = '', forte = false, fmt = MOEDA) => {
      const r = wr.addRow([rot, v, obs]);
      r.getCell(2).numFmt = fmt;
      r.getCell(3).font = { size: 9, color: { argb: 'FF64748B' } };
      [1, 2, 3].forEach((c) => { r.getCell(c).border = borda; });
      if (forte) { r.font = { bold: true }; [1, 2, 3].forEach((c) => { r.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: CINZA } }; }); }
    };
    secao('1. CMV — Custo das Mercadorias Vendidas');
    linha('Insumos consumidos nas vendas', t.insumos, 'Pela ficha técnica de cada produto vendido');
    linha('Mão de obra de montagem', t.mao_de_obra, 'Custo por unidade definido no produto');
    linha('Corte do isopor', t.corte_isopor, 'Rateado por placa cortada');
    linha('(−) Insumos que voltaram em devoluções de venda', -t.devolucoes);
    linha('CMV do período', t.cmv, '', true);
    linha('Unidades vendidas', t.unidades, '', false, '#,##0');
    linha('CMV médio por unidade', t.cmv_medio);
    wr.addRow([]);
    secao('2. Faturamento e margem');
    linha('Faturamento total (NF-e de venda autorizadas)', t.faturamento_total, 'Receita de vendas importada da UpSeller');
    linha('Faturamento das notas que deram baixa no estoque', t.faturamento_com_baixa, 'Base para a margem abaixo');
    linha('CMV dessas notas', t.cmv_notas);
    linha('Margem bruta', t.margem_bruta, t.margem_percentual != null ? `${String(t.margem_percentual).replace('.', ',')}% do faturamento com baixa` : 'Sem notas com baixa no período', true);
    wr.addRow([]);
    secao('3. Movimentação do estoque de insumos de produção');
    linha('Estoque inicial', somaProd(4), `Em ${dataBR(inicio)}`);
    linha('(+) Entradas (compras, ajustes e devoluções)', somaProd(6));
    linha('(−) Saídas para o CMV', -somaProd(8));
    linha('(−) Perdas', -somaProd(9));
    linha('(−) Outras saídas', -somaProd(10), 'Ajustes, devoluções a fornecedor, uso interno');
    linha('Estoque final', somaProd(12), `Em ${dataBR(fim)}, ao custo médio`, true);
    wr.addRow([]);
    secao('4. Outros');
    linha('Perdas de produção', t.perdas);
    linha('Material de uso e consumo (despesa, fora do CMV)', t.consumo);
    linha('Estoque final de uso e consumo', round(somaCol(12) - somaProd(12), 2));
    wr.addRow([]);
    const nota = wr.addRow(['Observações: valores de estoque calculados pelo custo médio ponderado. O estoque inicial é obtido a partir do estoque final menos as movimentações do período.']);
    wr.mergeCells(nota.number, 1, nota.number, 3);
    nota.getCell(1).font = { size: 9, italic: true, color: { argb: 'FF64748B' } };
    nota.getCell(1).alignment = { wrapText: true };
    nota.height = 30;

    // 2) Inventário
    const wi = wb.addWorksheet('Inventário de insumos');
    cabecalho(wi, 'Inventário e movimentação de insumos', 14);
    tabela(wi, [
      { titulo: 'Insumo', largura: 42 }, { titulo: 'Grupo', largura: 14 }, { titulo: 'Unid.', largura: 7 },
      { titulo: 'Saldo inicial (qtd)', largura: 13, fmt: QTD }, { titulo: 'Saldo inicial (R$)', largura: 15, fmt: MOEDA },
      { titulo: 'Entradas (qtd)', largura: 13, fmt: QTD }, { titulo: 'Entradas (R$)', largura: 15, fmt: MOEDA },
      { titulo: 'Saídas (qtd)', largura: 13, fmt: QTD }, { titulo: 'Saídas p/ CMV (R$)', largura: 15, fmt: MOEDA },
      { titulo: 'Perdas (R$)', largura: 13, fmt: MOEDA }, { titulo: 'Outras saídas (R$)', largura: 14, fmt: MOEDA },
      { titulo: 'Saldo final (qtd)', largura: 13, fmt: QTD }, { titulo: 'Saldo final (R$)', largura: 15, fmt: MOEDA }, { titulo: 'Custo médio (R$)', largura: 13, fmt: '"R$" #,##0.0000' },
    ], inv, ['TOTAL', '', '', null, somaCol(4), null, somaCol(6), null, somaCol(8), somaCol(9), somaCol(10), null, somaCol(12), null]);

    // 3) CMV por produto
    const wp = wb.addWorksheet('CMV por produto');
    cabecalho(wp, 'CMV por produto', 7);
    const pp = painel.por_produto;
    tabela(wp, [
      { titulo: 'Produto', largura: 60 }, { titulo: 'Unidades vendidas', largura: 13, fmt: '#,##0' }, { titulo: 'CMV total (R$)', largura: 16, fmt: MOEDA },
      { titulo: 'CMV unitário (R$)', largura: 15, fmt: MOEDA }, { titulo: 'Faturamento (R$)', largura: 16, fmt: MOEDA }, { titulo: 'Lucro bruto (R$)', largura: 16, fmt: MOEDA },
      { titulo: 'Margem (%)', largura: 11, fmt: '0.0"%"' },
    ], pp.map((p: any) => [p.nome, p.unidades, p.cmv, p.cmv_unitario, p.receita || null, p.receita ? round(p.receita - p.cmv, 2) : null, p.margem]),
    ['TOTAL', pp.reduce((a: number, p: any) => a + p.unidades, 0), round(pp.reduce((a: number, p: any) => a + p.cmv, 0), 2), null,
      round(pp.reduce((a: number, p: any) => a + p.receita, 0), 2), round(pp.reduce((a: number, p: any) => a + (p.receita ? p.receita - p.cmv : 0), 0), 2), null]);

    // 4) Compras
    const wc = wb.addWorksheet('Compras (NF de entrada)');
    cabecalho(wc, 'Entradas de insumos por nota fiscal de compra', 5);
    const compras = new Map<string, { data: string; numero: string; fornecedor: string; itens: number; valor: number }>();
    for (const m of movsPeriodo.filter((x: any) => x.tipo === 'entrada_nf')) {
      const n = notas.compra.get(m.nota_id);
      const k = m.nota_id || m.id;
      const g = compras.get(k) || { data: m.data, numero: n?.numero || '', fornecedor: n?.fornecedor || '', itens: 0, valor: 0 };
      g.itens++; g.valor += m.custo_total;
      compras.set(k, g);
    }
    const lc = [...compras.values()].sort((a, b) => a.data.localeCompare(b.data));
    tabela(wc, [{ titulo: 'Data', largura: 12 }, { titulo: 'NF', largura: 12 }, { titulo: 'Fornecedor', largura: 50 }, { titulo: 'Itens', largura: 8, fmt: '#,##0' }, { titulo: 'Valor em estoque (R$)', largura: 18, fmt: MOEDA }],
      lc.map((c) => [dataBR(c.data), c.numero, c.fornecedor, c.itens, round(c.valor, 2)]), ['TOTAL', '', '', lc.reduce((a, c) => a + c.itens, 0), round(lc.reduce((a, c) => a + c.valor, 0), 2)]);

    // 5) Movimentações detalhadas
    const wm = wb.addWorksheet('Movimentações');
    cabecalho(wm, 'Movimentações detalhadas', 11);
    const linhasM = movsPeriodo.map((m: any) => {
      const i = ins.get(m.insumo_id);
      const nc = m.nota_id ? notas.compra.get(m.nota_id) : null;
      const nv = m.nota_venda_id ? notas.venda.get(m.nota_venda_id) : null;
      return [dataBR(m.data), NOMES_TIPO[m.tipo] || m.tipo, NOMES_MOTIVO[m.motivo] || m.motivo, nc ? `NF ${nc.numero}` : nv ? `NF ${nv.numero}` : '', nc?.fornecedor || nv?.cliente_nome || '',
        m.produto_id ? prod.get(m.produto_id) || '' : '', m.componente ? COMP[m.componente] : i?.nome || '', m.componente ? 'un' : m.unidade_original || i?.unidade || '',
        round(m.quantidade, 4), round(m.custo_unitario, 4), round((m.quantidade >= 0 ? 1 : -1) * m.custo_total, 2)];
    });
    tabela(wm, [
      { titulo: 'Data', largura: 11 }, { titulo: 'Tipo', largura: 20 }, { titulo: 'Motivo', largura: 18 }, { titulo: 'Documento', largura: 11 }, { titulo: 'Fornecedor / cliente', largura: 30 },
      { titulo: 'Produto', largura: 34 }, { titulo: 'Insumo / componente', largura: 36 }, { titulo: 'Unid.', largura: 7 },
      { titulo: 'Quantidade', largura: 12, fmt: '#,##0.####;[Red]-#,##0.####' }, { titulo: 'Custo unit. (R$)', largura: 13, fmt: '"R$" #,##0.0000' }, { titulo: 'Valor (R$)', largura: 14, fmt: MOEDA },
    ], linhasM, ['TOTAL', '', '', '', '', '', '', '', null, null, round(linhasM.reduce((a: number, l: any[]) => a + l[10], 0), 2)]);

    const buf = await wb.xlsx.writeBuffer();
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="estoque-e-cmv_${inicio}_a_${fim}.xlsx"` });
    res.send(Buffer.from(buf as ArrayBuffer));
  }
}
