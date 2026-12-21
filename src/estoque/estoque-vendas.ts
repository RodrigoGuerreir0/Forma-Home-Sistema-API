import { Body, Controller, Get, Injectable, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { agora, erro, novoId, round, validar, zData, zn } from '../common/util';
import { cortePorUnidade, EstoqueService, movDoc } from './estoque.service';
import { recalcularPepsSeguro } from './custo-peps';

/**
 * Estoque pelas notas de venda:
 * - cada SKU (código do produto na nota) é ligado a um produto com ficha técnica;
 * - a partir da data de início, cada nota de venda autorizada dá baixa nos insumos (CMV);
 * - nota cancelada/estornada depois da baixa: a baixa é desfeita;
 * - nota de devolução: o usuário escolhe quais insumos voltam ao estoque.
 */
const CHAVE_INICIO = 'estoque_vendas_inicio';
const LOTE = 100;

const DevolverIn = z.object({
  itens: z.array(z.object({ insumo_id: z.string().min(1), quantidade: zn(z.number().gt(0)), custo_unitario: zn(z.number().min(0)).optional() })).default([]),
});

@Injectable()
export class EstoqueVendasService {
  constructor(private readonly prisma: PrismaService, private readonly estoque: EstoqueService) {}
  private get db(): any { return this.prisma as any; }
  private rodando: Promise<any> | null = null;

  async inicio(): Promise<string | null> {
    const c = await this.db.config.findUnique({ where: { id: CHAVE_INICIO } });
    return (c?.dados as any)?.data || null;
  }

  async definirInicio(data: string | null) {
    await this.db.config.upsert({ where: { id: CHAVE_INICIO }, create: { id: CHAVE_INICIO, dados: { data } }, update: { dados: { data } } });
  }

  /** Roda a baixa/reversão. Se já estiver rodando, espera a rodada atual e roda de novo. */
  async processar(): Promise<any> {
    while (this.rodando) await this.rodando.catch(() => null);
    this.rodando = this.executar();
    try {
      const r = await this.rodando;
      if (r.baixadas || r.revertidas) await recalcularPepsSeguro(this.prisma);
      return r;
    } finally { this.rodando = null; }
  }

  private async desfazerMovs(tx: any, movs: any[]) {
    for (const m of movs) {
      if (!m.insumo_id) continue;
      const fator = m.fator_unidade ?? 1;
      const q = -m.quantidade * fator; // baixa: volta; devolução: sai de novo
      const c = m.custo_unitario / fator;
      const ins = await tx.insumo.findUnique({ where: { id: m.insumo_id } });
      if (!ins) continue;
      const e0 = ins.estoque_atual;
      const e1 = e0 + q;
      let c1 = ins.custo_medio;
      if (q > 0) { const base = Math.max(e0, 0); c1 = (base * ins.custo_medio + q * c) / (base + q); }
      await tx.insumo.update({ where: { id: ins.id }, data: { estoque_atual: e1, custo_medio: c1 } });
    }
    if (movs.length) await tx.movimentacao.deleteMany({ where: { id: { in: movs.map((m) => m.id) } } });
  }

  private async executar() {
    const inicio = await this.inicio();
    const res = { baixadas: 0, revertidas: 0, sem_vinculo: 0 };

    // 1) desfaz baixas de notas canceladas/estornadas ou anteriores à data de início
    const desfazer = await this.db.notaVenda.findMany({
      where: { estoque_status: 'baixada', OR: [{ situacao: { not: 'autorizada' } }, ...(inicio ? [{ data_emissao: { lt: inicio } }] : [{}])] },
      select: { id: true, data_emissao: true, situacao: true },
    });
    for (const n of desfazer) {
      await this.db.$transaction(async (tx: any) => {
        const movs = await tx.movimentacao.findMany({ where: { nota_venda_id: n.id } });
        await this.desfazerMovs(tx, movs);
        await tx.notaVenda.update({ where: { id: n.id }, data: { estoque_status: n.situacao !== 'autorizada' ? 'revertida' : '' } });
      });
      res.revertidas++;
    }
    if (!inicio) return res;

    // 2) baixa das notas de venda
    const skus = new Map<string, string>((await this.db.produtoSku.findMany()).map((s: any) => [s.codigo, s.produto_id]));
    const produtos = new Map<string, any>((await this.db.produto.findMany()).map((p: any) => [p.id, p]));
    const fichas = await this.db.fichaTecnica.findMany();
    const insumos = await this.estoque.mapaInsumos();
    const corteValor = await this.estoque.valorCorte();
    const fichaDe = new Map<string, any[]>();
    for (const f of fichas) if (insumos[f.insumo_id]) fichaDe.set(f.produto_id, [...(fichaDe.get(f.produto_id) || []), f]);

    let cursor: string | undefined;
    for (;;) {
      const notas = await this.db.notaVenda.findMany({
        where: { tipo: 'venda', situacao: 'autorizada', estoque_status: '', data_emissao: { gte: inicio }, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: { id: true, data_emissao: true, itens: { select: { codigo: true, quantidade: true } } },
        orderBy: { id: 'asc' }, take: LOTE,
      });
      if (!notas.length) break;
      cursor = notas[notas.length - 1].id;
      const movs: any[] = [];
      const dec = new Map<string, number>();
      const prontas: string[] = [];
      for (const n of notas) {
        if (!n.itens.length || n.itens.some((i: any) => !skus.has(i.codigo))) { res.sem_vinculo++; continue; }
        const lote = novoId();
        for (const it of n.itens) {
          const pid = skus.get(it.codigo)!;
          const prod = produtos.get(pid);
          if (!prod) continue;
          const ficha = fichaDe.get(pid) || [];
          const extra = { produto_id: pid, quantidade_produto: it.quantidade, lote_id: lote };
          for (const f of ficha) {
            const q = f.quantidade * it.quantidade;
            dec.set(f.insumo_id, (dec.get(f.insumo_id) || 0) + q);
            movs.push({ ...movDoc(n.data_emissao, 'baixa_venda', f.insumo_id, -q, insumos[f.insumo_id].custo_medio, 'venda', extra), nota_venda_id: n.id });
          }
          if (prod.mao_de_obra > 0) movs.push({ ...movDoc(n.data_emissao, 'baixa_venda', null, -it.quantidade, prod.mao_de_obra, 'venda', extra), componente: 'mao_de_obra', nota_venda_id: n.id });
          const corte = cortePorUnidade(ficha, insumos, corteValor);
          if (corte > 0) movs.push({ ...movDoc(n.data_emissao, 'baixa_venda', null, -it.quantidade, corte, 'venda', extra), componente: 'corte_isopor', nota_venda_id: n.id });
        }
        prontas.push(n.id);
      }
      if (!prontas.length) continue;
      await this.db.$transaction(async (tx: any) => {
        for (const [iid, q] of dec) await tx.insumo.update({ where: { id: iid }, data: { estoque_atual: { decrement: q } } });
        for (let i = 0; i < movs.length; i += 1000) await tx.movimentacao.createMany({ data: movs.slice(i, i + 1000) });
        await tx.notaVenda.updateMany({ where: { id: { in: prontas }, estoque_status: '' }, data: { estoque_status: 'baixada' } });
      }, { timeout: 60000 });
      for (const [iid, q] of dec) insumos[iid].estoque_atual -= q;
      res.baixadas += prontas.length;
    }
    return res;
  }

  /**
   * Prévia (sem gravar nada) do que acontece ao trocar a data de início: quantas notas seriam baixadas,
   * quantas baixas seriam desfeitas e quantas ficariam esperando vínculo de SKU. Mesmas regras de executar().
   */
  async previaInicio(data: string | null) {
    const desfazer = await this.db.notaVenda.count({
      where: { estoque_status: 'baixada', OR: [{ situacao: { not: 'autorizada' } }, ...(data ? [{ data_emissao: { lt: data } }] : [{}])] },
    });
    const res = { data, desfazer, baixar: 0, sem_vinculo: 0, mantidas: 0 };
    if (!data) return res;
    res.mantidas = await this.db.notaVenda.count({ where: { estoque_status: 'baixada', situacao: 'autorizada', data_emissao: { gte: data } } });
    const skus = new Set<string>((await this.db.produtoSku.findMany({ select: { codigo: true } })).map((s: any) => s.codigo));
    let cursor: string | undefined;
    for (;;) {
      const notas = await this.db.notaVenda.findMany({
        where: { tipo: 'venda', situacao: 'autorizada', estoque_status: '', data_emissao: { gte: data }, ...(cursor ? { id: { gt: cursor } } : {}) },
        select: { id: true, itens: { select: { codigo: true } } }, orderBy: { id: 'asc' }, take: 1000,
      });
      if (!notas.length) break;
      cursor = notas[notas.length - 1].id;
      for (const n of notas) {
        if (!n.itens.length || n.itens.some((i: any) => !skus.has(i.codigo))) res.sem_vinculo++;
        else res.baixar++;
      }
    }
    return res;
  }

  /** Sugestão de insumos que voltam numa devolução. */
  async propostaDevolucao(id: string) {
    const dev = await this.db.notaVenda.findUnique({ where: { id }, include: { itens: true } });
    if (!dev || dev.tipo !== 'devolucao') throw erro(404, 'Nota de devolução não encontrada.');
    const insumos = await this.estoque.mapaInsumos();
    const linhas = new Map<string, { insumo_id: string; nome: string; unidade: string; quantidade: number; custo_unitario: number }>();
    const add = (iid: string, q: number, c: number) => {
      const ins = insumos[iid];
      if (!ins || q <= 0) return;
      const l = linhas.get(iid) || { insumo_id: iid, nome: ins.nome, unidade: ins.unidade, quantidade: 0, custo_unitario: c };
      l.quantidade = round(l.quantidade + q, 4);
      linhas.set(iid, l);
    };
    let origem = 'ficha';
    let venda: any = null;
    if (dev.chave_referenciada) venda = await this.db.notaVenda.findUnique({ where: { chave: dev.chave_referenciada }, select: { id: true, numero: true, qtd_itens: true, estoque_status: true } });
    const movsVenda = venda ? await this.db.movimentacao.findMany({ where: { nota_venda_id: venda.id, tipo: 'baixa_venda', insumo_id: { not: null } } }) : [];
    if (movsVenda.length) {
      origem = 'venda';
      const prop = venda.qtd_itens > 0 ? Math.min(1, dev.qtd_itens / venda.qtd_itens) : 1;
      for (const m of movsVenda) add(m.insumo_id, -m.quantidade * prop, m.custo_unitario);
    } else {
      const skus = new Map<string, string>((await this.db.produtoSku.findMany()).map((s: any) => [s.codigo, s.produto_id]));
      for (const it of dev.itens) {
        const pid = skus.get(it.codigo);
        if (!pid) continue;
        for (const f of await this.db.fichaTecnica.findMany({ where: { produto_id: pid } })) add(f.insumo_id, f.quantidade * it.quantidade, insumos[f.insumo_id]?.custo_medio || 0);
      }
    }
    const semVinculo = dev.itens.filter((i: any) => origem === 'ficha').length && !linhas.size;
    return {
      nota: { id: dev.id, numero: dev.numero, data: dev.data_emissao, cliente: dev.cliente_nome, valor: dev.valor_total, estoque_status: dev.estoque_status,
        itens: dev.itens.map((i: any) => ({ codigo: i.codigo, descricao: i.descricao, quantidade: i.quantidade })) },
      venda_referenciada: venda ? { numero: venda.numero, baixada: venda.estoque_status === 'baixada' } : null,
      origem,
      aviso: semVinculo ? 'Os SKUs desta devolução não estão ligados a nenhum produto. Ligue-os em Produtos ou informe os insumos à mão.' : null,
      insumos: [...linhas.values()],
    };
  }

  async registrarDevolucao(id: string, body: unknown) {
    const b = validar(DevolverIn, body);
    const dev = await this.db.notaVenda.findUnique({ where: { id } });
    if (!dev || dev.tipo !== 'devolucao') throw erro(404, 'Nota de devolução não encontrada.');
    if (dev.estoque_status) throw erro(400, 'Esta devolução já foi analisada. Desfaça antes de analisar de novo.');
    const insumos = await this.estoque.mapaInsumos();
    for (const i of b.itens) if (!insumos[i.insumo_id]) throw erro(400, 'Insumo não encontrado.');
    const lote = novoId();
    await this.db.$transaction(async (tx: any) => {
      for (const i of b.itens) {
        const ins = await tx.insumo.findUnique({ where: { id: i.insumo_id } });
        const c = i.custo_unitario ?? ins.custo_medio;
        const base = Math.max(ins.estoque_atual, 0);
        const c1 = (base * ins.custo_medio + i.quantidade * c) / (base + i.quantidade);
        await tx.insumo.update({ where: { id: ins.id }, data: { estoque_atual: ins.estoque_atual + i.quantidade, custo_medio: c1 } });
        await tx.movimentacao.create({
          data: { ...movDoc(dev.data_emissao, 'devolucao_venda', ins.id, i.quantidade, c, 'devolucao_venda', { lote_id: lote }), nota_venda_id: dev.id },
        });
      }
      const r = await tx.notaVenda.updateMany({ where: { id, estoque_status: '' }, data: { estoque_status: b.itens.length ? 'devolvida' : 'sem_retorno' } });
      if (!r.count) throw erro(409, 'Esta devolução acabou de ser analisada em outra aba.');
    });
    await recalcularPepsSeguro(this.prisma);
    return { ok: true, insumos: b.itens.length };
  }

  async desfazerDevolucao(id: string) {
    const dev = await this.db.notaVenda.findUnique({ where: { id } });
    if (!dev || dev.tipo !== 'devolucao') throw erro(404, 'Nota de devolução não encontrada.');
    await this.db.$transaction(async (tx: any) => {
      const movs = await tx.movimentacao.findMany({ where: { nota_venda_id: id, tipo: 'devolucao_venda' } });
      await this.desfazerMovs(tx, movs);
      await tx.notaVenda.update({ where: { id }, data: { estoque_status: '' } });
    });
    await recalcularPepsSeguro(this.prisma);
    return { ok: true };
  }
}

@Controller('api/estoque-vendas')
export class EstoqueVendasController {
  constructor(private readonly prisma: PrismaService, private readonly svc: EstoqueVendasService) {}
  private get db(): any { return this.prisma as any; }

  /**
   * Situação da baixa pelas notas. Com ?previa=AAAA-MM-DD (ou ?previa=nenhuma para desligar) devolve também
   * `previa`: o que salvar essa data faria (só leitura, nada é gravado).
   */
  @Get()
  async situacao(@Query('previa') previa?: string) {
    if (previa !== undefined && previa !== '') {
      const data = previa === 'nenhuma' ? null : validar(zData, previa);
      return { ...(await this.situacaoAtual()), previa: await this.svc.previaInicio(data) };
    }
    return this.situacaoAtual();
  }

  private async situacaoAtual() {
    const inicio = await this.svc.inicio();
    const w = inicio ? { data_emissao: { gte: inicio } } : { id: '-' };
    const [baixadas, pendentes, devolucoes, negativos, skusSem] = await Promise.all([
      this.db.notaVenda.count({ where: { ...w, tipo: 'venda', estoque_status: 'baixada' } }),
      this.db.notaVenda.count({ where: { ...w, tipo: 'venda', situacao: 'autorizada', estoque_status: '' } }),
      this.db.notaVenda.findMany({
        where: { ...w, tipo: 'devolucao', situacao: 'autorizada' }, orderBy: { data_emissao: 'desc' }, take: 300,
        select: { id: true, numero: true, data_emissao: true, cliente_nome: true, valor_total: true, estoque_status: true, canal_cnpj: true },
      }),
      this.db.insumo.findMany({ where: { estoque_atual: { lt: -1e-9 } }, select: { id: true, nome: true, estoque_atual: true, unidade: true }, orderBy: { nome: 'asc' } }),
      this.listaSkus().then((l) => l.filter((s) => !s.produto_id)),
    ]);
    return {
      inicio, notas_baixadas: baixadas, notas_pendentes: pendentes, skus_sem_vinculo: skusSem.length,
      devolucoes: devolucoes.map((d: any) => ({ ...d })), devolucoes_pendentes: devolucoes.filter((d: any) => !d.estoque_status).length,
      insumos_negativos: negativos,
    };
  }

  @Put('inicio')
  async inicio(@Body() body: any) {
    const data = body?.data ? validar(zData, body.data) : null;
    await this.svc.definirInicio(data);
    return { ok: true, ...(await this.svc.processar()) };
  }

  @Post('processar')
  processar() { return this.svc.processar(); }

  /** Todos os SKUs que aparecem nas notas de venda, com o produto ligado. */
  @Get('skus')
  skus() { return this.listaSkus(); }

  async listaSkus(): Promise<any[]> {
    const linhas: any[] = await this.db.$queryRawUnsafe(
      `SELECT i.codigo AS codigo, MAX(i.descricao) AS descricao, SUM(i.quantidade) AS quantidade, COUNT(DISTINCT i.nota_id) AS notas,
              MIN(n.data_emissao) AS primeira, MAX(n.data_emissao) AS ultima
         FROM notas_venda_itens i JOIN notas_venda n ON n.id = i.nota_id
        WHERE n.tipo = 'venda' AND i.codigo <> ''
        GROUP BY i.codigo ORDER BY quantidade DESC`);
    const vinc = new Map<string, string>((await this.db.produtoSku.findMany()).map((s: any) => [s.codigo, s.produto_id]));
    const nomes = new Map<string, string>((await this.db.produto.findMany({ select: { id: true, nome: true } })).map((p: any) => [p.id, p.nome]));
    const vistos = new Set(linhas.map((l) => l.codigo));
    const extras = [...vinc.keys()].filter((c) => !vistos.has(c)).map((c) => ({ codigo: c, descricao: '', quantidade: 0, notas: 0, primeira: null, ultima: null }));
    return [...linhas, ...extras].map((l: any) => ({
      codigo: l.codigo, descricao: l.descricao, quantidade: Number(l.quantidade), notas: Number(l.notas), primeira: l.primeira, ultima: l.ultima,
      produto_id: vinc.get(l.codigo) || null, produto_nome: vinc.get(l.codigo) ? nomes.get(vinc.get(l.codigo)!) || '' : null,
    }));
  }

  @Put('skus/:codigo')
  async vincular(@Param('codigo') codigo: string, @Body() body: any) {
    const pid = body?.produto_id ? String(body.produto_id) : null;
    if (pid) {
      if (!(await this.db.produto.findUnique({ where: { id: pid } }))) throw erro(404, 'Produto não encontrado.');
      await this.db.produtoSku.upsert({ where: { codigo }, create: { codigo, produto_id: pid, criado_em: agora() }, update: { produto_id: pid } });
    } else {
      await this.db.produtoSku.deleteMany({ where: { codigo } });
    }
    return { ok: true, ...(await this.svc.processar()) };
  }

  @Get('devolucoes/:id')
  proposta(@Param('id') id: string) { return this.svc.propostaDevolucao(id); }

  @Post('devolucoes/:id')
  devolver(@Param('id') id: string, @Body() body: unknown) { return this.svc.registrarDevolucao(id, body); }

  @Post('devolucoes/:id/desfazer')
  desfazer(@Param('id') id: string) { return this.svc.desfazerDevolucao(id); }
}
