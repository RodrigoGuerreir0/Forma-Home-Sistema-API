import { Body, Controller, Delete, Get, Param, Post, Put, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../prisma.service';
import { agora, erro, hoje, novoId, round, validar, zData, zn } from '../common/util';
import { Conta } from './plano';
import { MotorContabil, mesesEntre, Partida } from './motor';

const LINHAS_DRE: { id: string; nome: string; tipo: 'grupo' | 'total'; grupos?: string[]; sinal?: number }[] = [
  { id: 'receita', nome: 'Receita bruta de vendas', tipo: 'grupo' },
  { id: 'deducao', nome: '(−) Deduções da receita bruta', tipo: 'grupo' },
  { id: 'receita_liquida', nome: '= Receita líquida', tipo: 'total', grupos: ['receita', 'deducao'] },
  { id: 'custo', nome: '(−) Custo dos produtos vendidos', tipo: 'grupo' },
  { id: 'lucro_bruto', nome: '= Lucro bruto', tipo: 'total', grupos: ['receita', 'deducao', 'custo'] },
  { id: 'vendas', nome: '(−) Despesas com vendas', tipo: 'grupo' },
  { id: 'administrativas', nome: '(−) Despesas administrativas', tipo: 'grupo' },
  { id: 'tributarias', nome: '(−) Despesas tributárias', tipo: 'grupo' },
  { id: 'depreciacao', nome: '(−) Depreciação', tipo: 'grupo' },
  { id: 'operacional', nome: '= Resultado operacional', tipo: 'total', grupos: ['receita', 'deducao', 'custo', 'vendas', 'administrativas', 'tributarias', 'depreciacao'] },
  { id: 'rec_financeira', nome: '(+) Receitas financeiras', tipo: 'grupo' },
  { id: 'desp_financeira', nome: '(−) Despesas financeiras', tipo: 'grupo' },
  { id: 'outras', nome: '(±) Outras receitas e despesas', tipo: 'grupo' },
  { id: 'liquido', nome: '= Resultado líquido do período', tipo: 'total', grupos: ['receita', 'deducao', 'custo', 'vendas', 'administrativas', 'tributarias', 'depreciacao', 'rec_financeira', 'desp_financeira', 'outras'] },
];

const ConfigIn = z.object({
  inicio: zData,
  abertura_atividade: zData.nullable().optional(),
  receitas_anteriores: z.record(z.string().regex(/^\d{4}-\d{2}$/), zn(z.number().min(0))).default({}),
});
const AberturaIn = z.object({
  tipo: z.enum(['saldo', 'imobilizado']),
  conta: z.string().min(1).max(40),
  descricao: z.string().trim().min(1).max(255),
  valor: zn(z.number()),
  data_aquisicao: zData.nullable().optional(),
  vida_util_anos: zn(z.number().positive()).nullable().optional(),
});

@Controller('api/contabil')
export class ContabilController {
  private motor: MotorContabil;
  constructor(private readonly prisma: PrismaService) { this.motor = new MotorContabil(prisma); }
  private get db(): any { return this.prisma as any; }

  private async periodo(q: any) {
    const cfg = await this.motor.config();
    const fim = q.fim || hoje();
    let inicio = q.inicio || `${fim.slice(0, 4)}-01-01`;
    if (inicio < cfg.inicio) inicio = cfg.inicio;
    return { inicio, fim, cfg };
  }

  // ---------- balancete ----------
  private montarBalancete(contas: Conta[], partidas: Partida[], inicio: string, fim: string, inicioExercicio: string) {
    const ana = contas.filter((c) => !c.sintetica);
    const mov = new Map<string, { ant: number; deb: number; cred: number }>();
    for (const c of ana) mov.set(c.codigo, { ant: 0, deb: 0, cred: 0 });
    const resultado = (cod: string) => /^[45678]/.test(cod);
    for (const p of partidas) {
      if (p.data > fim) continue;
      for (const [cod, lado] of [[p.debito, 1], [p.credito, -1]] as [string, number][]) {
        const m = mov.get(cod) || { ant: 0, deb: 0, cred: 0 };
        mov.set(cod, m);
        if (p.data < inicio) {
          if (resultado(cod) && p.data < inicioExercicio) continue;
          m.ant += lado * p.valor;
        } else if (lado > 0) m.deb += p.valor; else m.cred += p.valor;
      }
    }
    const linhas = contas.map((c) => {
      const filhos = c.sintetica ? ana.filter((a) => a.codigo.startsWith(`${c.codigo}.`)) : [c];
      const s = filhos.reduce((acc, f) => { const m = mov.get(f.codigo)!; return { ant: acc.ant + m.ant, deb: acc.deb + m.deb, cred: acc.cred + m.cred }; }, { ant: 0, deb: 0, cred: 0 });
      const atual = s.ant + s.deb - s.cred;
      return {
        codigo: c.codigo, nome: c.nome, sintetica: !!c.sintetica, nivel: c.codigo.split('.').length, natureza: c.natureza, grupo: c.grupo,
        saldo_anterior: round(s.ant, 2), debitos: round(s.deb, 2), creditos: round(s.cred, 2), saldo_atual: round(atual, 2),
      };
    }).filter((l) => Math.abs(l.saldo_anterior) + l.debitos + l.creditos + Math.abs(l.saldo_atual) > 0.004);
    const tot = linhas.filter((l) => !l.sintetica).reduce((a, l) => ({ deb: a.deb + l.debitos, cred: a.cred + l.creditos, dev: a.dev + Math.max(0, l.saldo_atual), cre: a.cre + Math.max(0, -l.saldo_atual) }), { deb: 0, cred: 0, dev: 0, cre: 0 });
    return { linhas, totais: { debitos: round(tot.deb, 2), creditos: round(tot.cred, 2), saldos_devedores: round(tot.dev, 2), saldos_credores: round(tot.cre, 2) } };
  }

  @Get('balancete')
  async balancete(@Query() q: any) {
    const { inicio, fim, cfg } = await this.periodo(q);
    const { contas } = await this.motor.plano();
    const { partidas, avisos } = await this.motor.partidas(fim);
    const inicioExercicio = `${fim.slice(0, 4)}-01-01` > cfg.inicio ? `${fim.slice(0, 4)}-01-01` : cfg.inicio;
    const b = this.montarBalancete(contas, partidas, inicio, fim, inicioExercicio);
    const res = b.linhas.filter((l) => !l.sintetica && /^[45678]/.test(l.codigo)).reduce((a, l) => a - l.saldo_atual, 0);
    return { inicio, fim, inicio_contabilidade: cfg.inicio, ...b, resultado_exercicio: round(res, 2), avisos: { sem_categoria: avisos.sem_categoria, sem_categoria_valor: avisos.sem_categoria_valor, transferencias_sem_par: avisos.transferencias_sem_par } };
  }

  // ---------- DRE ----------
  @Get('dre')
  async dre(@Query() q: any) {
    const { inicio, fim } = await this.periodo(q);
    const { contas } = await this.motor.plano();
    const { partidas } = await this.motor.partidas(fim);
    const meses = mesesEntre(inicio, fim);
    const porConta = new Map<string, Record<string, number>>();
    for (const p of partidas) {
      if (p.data < inicio || p.data > fim) continue;
      const mes = p.data.slice(0, 7);
      for (const [cod, s] of [[p.credito, 1], [p.debito, -1]] as [string, number][]) {
        if (!/^[45678]/.test(cod)) continue;
        const m = porConta.get(cod) || {};
        m[mes] = (m[mes] || 0) + s * p.valor;
        porConta.set(cod, m);
      }
    }
    const contaDe = new Map(contas.map((c) => [c.codigo, c]));
    const grupoVal = (g: string) => {
      const vals: Record<string, number> = {};
      for (const [cod, m] of porConta) if (contaDe.get(cod)?.dre === g) for (const [mes, v] of Object.entries(m)) vals[mes] = (vals[mes] || 0) + v;
      return vals;
    };
    const total = (vals: Record<string, number>) => round(Object.values(vals).reduce((a, b) => a + b, 0), 2);
    const linhas: any[] = [];
    const receitaLiq = (() => { const r = grupoVal('receita'); const d = grupoVal('deducao'); const o: Record<string, number> = {}; for (const mes of meses) o[mes] = (r[mes] || 0) + (d[mes] || 0); return o; })();
    for (const l of LINHAS_DRE) {
      let vals: Record<string, number> = {};
      if (l.tipo === 'grupo') vals = grupoVal(l.id);
      else for (const g of l.grupos!) for (const [mes, v] of Object.entries(grupoVal(g))) vals[mes] = (vals[mes] || 0) + v;
      const detalhes = l.tipo === 'grupo'
        ? [...porConta.entries()].filter(([cod]) => contaDe.get(cod)?.dre === l.id).map(([cod, m]) => ({
          codigo: cod, nome: contaDe.get(cod)!.nome, meses: Object.fromEntries(meses.map((mes) => [mes, round(m[mes] || 0, 2)])), total: total(m),
        })).filter((d) => Math.abs(d.total) > 0.004 || Object.values(d.meses).some((v) => Math.abs(v) > 0.004)).sort((a, b) => a.codigo.localeCompare(b.codigo, 'pt-BR', { numeric: true }))
        : [];
      const tot = total(vals);
      const rl = total(receitaLiq);
      linhas.push({
        id: l.id, nome: l.nome, tipo: l.tipo, meses: Object.fromEntries(meses.map((mes) => [mes, round(vals[mes] || 0, 2)])), total: tot,
        percentual: rl ? round((tot / rl) * 100, 1) : null, detalhes,
      });
    }
    return { inicio, fim, meses, linhas };
  }

  // ---------- razão ----------
  @Get('razao')
  async razao(@Query() q: any) {
    const { inicio, fim, cfg } = await this.periodo(q);
    const conta = String(q.conta || '');
    if (!conta) throw erro(400, 'Informe a conta.');
    const { contas } = await this.motor.plano();
    const c = contas.find((x) => x.codigo === conta);
    if (!c) throw erro(404, 'Conta não encontrada.');
    const { partidas } = await this.motor.partidas(fim);
    const pertence = (cod: string) => cod === conta || cod.startsWith(`${conta}.`);
    const resultado = /^[45678]/.test(conta);
    const inicioEx = `${fim.slice(0, 4)}-01-01` > cfg.inicio ? `${fim.slice(0, 4)}-01-01` : cfg.inicio;
    let saldo = 0;
    const itens: any[] = [];
    for (const p of partidas) {
      if (p.data > fim) break;
      const d = pertence(p.debito) ? p.valor : 0;
      const cr = pertence(p.credito) ? p.valor : 0;
      if (!d && !cr) continue;
      if (p.data < inicio) { if (!resultado || p.data >= inicioEx) saldo += d - cr; continue; }
      if (itens.length === 0) itens.push({ data: inicio, historico: 'Saldo anterior', debito: 0, credito: 0, saldo: round(saldo, 2), inicial: true });
      saldo += d - cr;
      itens.push({ data: p.data, historico: p.historico, contrapartida: pertence(p.debito) ? p.credito : p.debito, debito: round(d, 2), credito: round(cr, 2), saldo: round(saldo, 2), origem: p.origem });
    }
    if (!itens.length) itens.push({ data: inicio, historico: 'Saldo anterior', debito: 0, credito: 0, saldo: round(saldo, 2), inicial: true });
    const nomes = new Map(contas.map((x) => [x.codigo, x.nome]));
    for (const i of itens) if (i.contrapartida) i.contrapartida_nome = nomes.get(i.contrapartida);
    return { conta: c, inicio, fim, itens: itens.slice(0, 3000), total_itens: itens.length, saldo_final: round(saldo, 2) };
  }

  // ---------- plano de contas e mapeamento ----------
  @Get('plano')
  async plano() {
    const { contas } = await this.motor.plano();
    const mapa = await this.motor.mapa();
    const usos: any[] = await this.db.$queryRawUnsafe(`SELECT categoria_id AS id, COUNT(*) AS n, SUM(valor) AS v FROM lancamentos WHERE categoria_id IS NOT NULL GROUP BY categoria_id`);
    const uso = new Map(usos.map((u) => [u.id, { n: Number(u.n), v: round(Number(u.v), 2) }]));
    const nomes = new Map(contas.map((c) => [c.codigo, c.nome]));
    return {
      contas,
      categorias: [...mapa.entries()].map(([id, m]) => ({
        id, nome: m.nome, conta: m.conta, sugerida: m.sugerida, personalizada: m.conta !== m.sugerida,
        conta_nome: m.conta === 'CLIENTES' ? 'Clientes do canal (repasse do marketplace)' : nomes.get(m.conta) || m.conta,
        lancamentos: uso.get(id)?.n || 0, valor: uso.get(id)?.v || 0,
      })).sort((a, b) => a.nome.localeCompare(b.nome)),
    };
  }

  @Put('mapa/:categoria')
  async mapear(@Param('categoria') categoria: string, @Body() body: any) {
    const conta = body?.conta ? String(body.conta) : null;
    if (!(await this.db.categoria.findUnique({ where: { id: categoria } }))) throw erro(404, 'Categoria não encontrada.');
    if (conta) {
      const { contas } = await this.motor.plano();
      if (conta !== 'CLIENTES' && !contas.some((c) => c.codigo === conta && !c.sintetica)) throw erro(400, 'Conta contábil inválida.');
      await this.db.contabilMapa.upsert({ where: { categoria_id: categoria }, create: { categoria_id: categoria, conta }, update: { conta } });
    } else await this.db.contabilMapa.deleteMany({ where: { categoria_id: categoria } });
    return { ok: true };
  }

  // ---------- configuração e abertura ----------
  @Get('config')
  async lerConfig() {
    const cfg = await this.motor.config();
    const abertura = await this.db.contabilAbertura.findMany({ orderBy: { criado_em: 'asc' } });
    return { ...cfg, abertura };
  }

  @Put('config')
  async salvarConfig(@Body() body: unknown) {
    const b = validar(ConfigIn, body);
    const dados = { inicio: b.inicio, abertura_atividade: b.abertura_atividade || null, receitas_anteriores: b.receitas_anteriores };
    await this.db.config.upsert({ where: { id: 'contabil' }, create: { id: 'contabil', dados }, update: { dados } });
    return { ok: true };
  }

  @Post('abertura')
  async criarAbertura(@Body() body: unknown) {
    const b = validar(AberturaIn, body);
    const doc = { id: novoId(), tipo: b.tipo, conta: b.conta, descricao: b.descricao, valor: round(b.valor, 2), data_aquisicao: b.data_aquisicao || null, vida_util_anos: b.vida_util_anos || null, criado_em: agora() };
    await this.db.contabilAbertura.create({ data: doc });
    return doc;
  }

  @Delete('abertura/:id')
  async apagarAbertura(@Param('id') id: string) {
    await this.db.contabilAbertura.deleteMany({ where: { id } });
    return { ok: true };
  }

  // ---------- conferência ----------
  @Get('conferencia')
  async conferencia(@Query() q: any) {
    const { fim, cfg } = await this.periodo(q);
    const { partidas, avisos } = await this.motor.partidas(fim);
    const { contas } = await this.motor.plano();
    const saldo = (pref: string) => round(partidas.reduce((a, p) => a + (p.debito.startsWith(pref) ? p.valor : 0) - (p.credito.startsWith(pref) ? p.valor : 0), 0), 2);
    const insumos = await this.db.insumo.findMany({ where: { grupo: 'producao' } });
    const estoqueFisico = round(insumos.reduce((a: number, i: any) => a + i.estoque_atual * i.custo_medio, 0), 2);
    const dasPago = round(partidas.filter((p) => p.origem === 'banco' && p.debito === '2.1.2.01').reduce((a, p) => a + p.valor, 0), 2);
    const clientes = contas.filter((c) => c.codigo.startsWith('1.1.2.01.')).map((c) => ({ conta: c.codigo, nome: c.nome, saldo: saldo(c.codigo) }));
    return {
      inicio_contabilidade: cfg.inicio,
      sem_categoria: { quantidade: avisos.sem_categoria, valor: avisos.sem_categoria_valor, saldo_conta: saldo('1.1.4.99') },
      transferencias: { sem_par: avisos.transferencias_sem_par, saldo_transito: saldo('1.1.4.02') },
      cartao: { sem_categoria: avisos.cartao_sem_categoria || 0, sem_categoria_valor: avisos.cartao_sem_categoria_valor || 0, pagamentos: avisos.cartao_pagamentos || 0, a_pagar: -saldo('2.1.3.01') },
      estoque: { contabil: saldo('1.1.3.01'), fisico: estoqueFisico, diferenca: round(saldo('1.1.3.01') - estoqueFisico, 2) },
      simples: { calculado: round(avisos.das.reduce((a: number, d: any) => a + d.das, 0), 2), pago: dasPago, a_recolher: -saldo('2.1.2.01'), meses: avisos.das },
      tarifas: avisos.tarifas,
      clientes,
    };
  }

  // ---------- exportar ----------
  @Get('exportar.xlsx')
  async exportar(@Query() q: any, @Res() res: any) {
    const bal = await this.balancete(q);
    const dre = await this.dre(q);
    const conf = await this.conferencia(q);
    const cfgF = await this.db.configFiscal.findUnique({ where: { id: 'principal' } }).catch(() => null);
    const cnpj = (cfgF?.cnpj || '64234783000150').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
    const razao = cfgF?.titular ? String(cfgF.titular).split(':')[0].trim() : '';
    const br = (d: string) => d.split('-').reverse().join('/');
    const AZUL = 'FF1E3A5F';
    const MOEDA = '#,##0.00;[Red]-#,##0.00';
    const borda = { top: { style: 'thin', color: { argb: 'FFD9DEE5' } }, bottom: { style: 'thin', color: { argb: 'FFD9DEE5' } }, left: { style: 'thin', color: { argb: 'FFD9DEE5' } }, right: { style: 'thin', color: { argb: 'FFD9DEE5' } } } as any;
    const wb = new ExcelJS.Workbook();
    const cab = (ws: ExcelJS.Worksheet, titulo: string, n: number) => {
      const linhas = ['FORMA HOME', `${razao ? `${razao} · ` : ''}CNPJ ${cnpj} · Simples Nacional – Anexo II`, `${titulo} — ${br(bal.inicio)} a ${br(bal.fim)}`, `Gerado em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })} · Demonstrações gerenciais (ITG 1000 / CPC)`];
      linhas.forEach((t, i) => { ws.mergeCells(i + 1, 1, i + 1, n); const c = ws.getCell(i + 1, 1); c.value = t; c.font = i === 0 ? { bold: true, size: 14, color: { argb: AZUL } } : i === 2 ? { bold: true, size: 12 } : { size: 9, color: { argb: 'FF64748B' } }; });
      ws.addRow([]);
    };
    const cabecalhoTabela = (ws: ExcelJS.Worksheet, cols: string[]) => {
      const r = ws.addRow(cols);
      r.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AZUL } }; c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }; c.border = borda; });
      r.height = 28;
      ws.views = [{ state: 'frozen', ySplit: r.number }];
    };
    // DRE
    const wd = wb.addWorksheet('DRE', { properties: { tabColor: { argb: AZUL } } });
    cab(wd, 'Demonstração do Resultado do Exercício', dre.meses.length + 3);
    cabecalhoTabela(wd, ['Descrição', ...dre.meses.map((m) => `${m.slice(5, 7)}/${m.slice(0, 4)}`), 'Total', '% RL']);
    wd.getColumn(1).width = 52;
    dre.meses.forEach((_, i) => { wd.getColumn(i + 2).width = 14; });
    wd.getColumn(dre.meses.length + 2).width = 15; wd.getColumn(dre.meses.length + 3).width = 8;
    for (const l of dre.linhas) {
      const r = wd.addRow([l.nome, ...dre.meses.map((m) => l.meses[m]), l.total, l.percentual != null ? l.percentual / 100 : null]);
      r.eachCell({ includeEmpty: true }, (c, i) => { c.border = borda; if (i > 1) c.numFmt = i === dre.meses.length + 3 ? '0.0%' : MOEDA; });
      if (l.tipo === 'total') r.eachCell({ includeEmpty: true }, (c) => { c.font = { bold: true }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } }; });
      else r.font = { bold: true };
      for (const d of l.detalhes) {
        const rd = wd.addRow([`   ${d.codigo} ${d.nome}`, ...dre.meses.map((m) => d.meses[m]), d.total, null]);
        rd.eachCell({ includeEmpty: true }, (c, i) => { c.border = borda; c.font = { size: 10, color: { argb: 'FF475569' } }; if (i > 1) c.numFmt = MOEDA; });
      }
    }
    // Balancete
    const wbal = wb.addWorksheet('Balancete');
    cab(wbal, 'Balancete de verificação', 6);
    cabecalhoTabela(wbal, ['Conta', 'Descrição', 'Saldo anterior', 'Débitos', 'Créditos', 'Saldo atual']);
    [16, 52, 16, 16, 16, 16].forEach((w, i) => { wbal.getColumn(i + 1).width = w; });
    const dc = (v: number) => (Math.abs(v) < 0.005 ? '0,00' : `${Math.abs(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${v >= 0 ? 'D' : 'C'}`);
    for (const l of bal.linhas) {
      const r = wbal.addRow([l.codigo, `${'  '.repeat(Math.max(0, l.nivel - 1))}${l.nome}`, dc(l.saldo_anterior), l.debitos, l.creditos, dc(l.saldo_atual)]);
      r.eachCell({ includeEmpty: true }, (c, i) => { c.border = borda; if (i === 4 || i === 5) c.numFmt = MOEDA; if (i === 3 || i === 6) c.alignment = { horizontal: 'right' }; });
      if (l.sintetica) r.font = { bold: l.nivel <= 2 };
    }
    const t = wbal.addRow(['', 'TOTAIS', '', bal.totais.debitos, bal.totais.creditos, '']);
    t.font = { bold: true };
    [4, 5].forEach((i) => { t.getCell(i).numFmt = MOEDA; });
    // Simples
    const ws = wb.addWorksheet('Simples Nacional');
    cab(ws, 'Apuração estimada do Simples Nacional (Anexo II)', 8);
    cabecalhoTabela(ws, ['Competência', 'Receita bruta', 'RBT12', 'Regra do RBT12', 'Faixa', 'Alíquota nominal', 'Alíquota efetiva', 'DAS estimado']);
    [12, 16, 16, 40, 7, 12, 12, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
    for (const d of conf.simples.meses) {
      const r = ws.addRow([`${d.mes.slice(5, 7)}/${d.mes.slice(0, 4)}`, d.receita, d.rbt12, d.regra, d.faixa, d.aliquota_nominal, d.aliquota_efetiva, d.das]);
      r.eachCell({ includeEmpty: true }, (c, i) => { c.border = borda; if ([2, 3, 8].includes(i)) c.numFmt = MOEDA; if ([6, 7].includes(i)) c.numFmt = '0.00%'; });
    }
    const buf = await wb.xlsx.writeBuffer();
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="contabilidade_${bal.inicio}_a_${bal.fim}.xlsx"` });
    res.send(Buffer.from(buf as ArrayBuffer));
  }
}
