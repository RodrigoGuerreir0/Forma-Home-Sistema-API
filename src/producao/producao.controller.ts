import { Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { agora, erro, ehDuplicado, hoje, isoData, novoId, parseData, somarDias, validar, zData, zn } from '../common/util';

/**
 * Produção: estoque de vasos impressos por modelo + cor.
 * É separado do estoque de insumos: nada aqui mexe em insumos, CMV ou movimentações de estoque.
 */
export const MOTIVOS_BAIXA: Record<string, string> = {
  montagem: 'Montagem / venda',
  defeito: 'Defeito / falha de impressão',
  ajuste: 'Ajuste de contagem',
  uso_interno: 'Uso interno / amostra',
};

/** Dias usados na média de saída diária (alerta de falta por dias de cobertura). */
const JANELA_SAIDA = 30;

const Item = z.object({ modelo_id: z.string().min(1), cor_id: z.string().min(1), quantidade: zn(z.number().int().gt(0)) });
const EntradaIn = z.object({
  data: zData,
  impressora_id: z.string().nullable().optional(),
  responsavel: z.string().trim().max(80).default(''),
  observacao: z.string().trim().max(500).default(''),
  itens: z.array(Item).min(1),
});
const BaixaIn = z.object({
  data: zData,
  motivo: z.enum(['montagem', 'defeito', 'ajuste', 'uso_interno']),
  responsavel: z.string().trim().max(80).default(''),
  observacao: z.string().trim().max(500).default(''),
  itens: z.array(Item).min(1),
});
const CadastroIn = z.object({ nome: z.string().trim().min(1).max(120), hex: z.string().default(''), ativo: z.boolean().default(true) });
const TABELAS: Record<string, { modelo: string; campoAtivo: string; campoMov: string; rotulo: string }> = {
  modelos: { modelo: 'prodModelo', campoAtivo: 'ativo', campoMov: 'modelo_id', rotulo: 'modelo' },
  cores: { modelo: 'prodCor', campoAtivo: 'ativo', campoMov: 'cor_id', rotulo: 'cor' },
  impressoras: { modelo: 'prodImpressora', campoAtivo: 'ativa', campoMov: 'impressora_id', rotulo: 'impressora' },
};

@Controller('api/producao')
export class ProducaoController {
  constructor(private readonly prisma: PrismaService) {}
  private get db(): any { return this.prisma as any; }

  // ---------- cadastros ----------
  @Get('cadastros')
  async cadastros() {
    if ((await this.db.prodImpressora.count()) === 0) {
      await this.db.prodImpressora.createMany({
        data: Array.from({ length: 18 }, (_, i) => ({ id: novoId(), nome: `Impressora ${String(i + 1).padStart(2, '0')}`, criado_em: agora() })),
      });
    }
    const [modelos, cores, impressoras, resp] = await Promise.all([
      this.db.prodModelo.findMany({ orderBy: { nome: 'asc' } }),
      this.db.prodCor.findMany({ orderBy: { nome: 'asc' } }),
      this.db.prodImpressora.findMany({ orderBy: { nome: 'asc' } }),
      this.db.prodMovimento.findMany({ where: { responsavel: { not: '' } }, distinct: ['responsavel'], select: { responsavel: true }, orderBy: { criado_em: 'desc' }, take: 30 }),
    ]);
    return { modelos, cores, impressoras, responsaveis: resp.map((r: any) => r.responsavel), motivos: MOTIVOS_BAIXA };
  }

  @Post('cadastros/:tabela')
  async criarCadastro(@Param('tabela') tabela: string, @Body() body: unknown) {
    const t = TABELAS[tabela];
    if (!t) throw erro(404, 'Cadastro não encontrado.');
    const b = validar(CadastroIn, body);
    const data: any = { id: novoId(), nome: b.nome, criado_em: agora() };
    if (tabela === 'cores') data.hex = b.hex;
    try {
      return await this.db[t.modelo].create({ data });
    } catch (e) {
      if (ehDuplicado(e)) throw erro(400, `Já existe ${t.rotulo === 'cor' ? 'uma cor' : t.rotulo === 'impressora' ? 'uma impressora' : 'um modelo'} com esse nome.`);
      throw e;
    }
  }

  @Put('cadastros/:tabela/:id')
  async editarCadastro(@Param('tabela') tabela: string, @Param('id') id: string, @Body() body: unknown) {
    const t = TABELAS[tabela];
    if (!t) throw erro(404, 'Cadastro não encontrado.');
    const b = validar(CadastroIn, body);
    const data: any = { nome: b.nome, [t.campoAtivo]: b.ativo };
    if (tabela === 'cores') data.hex = b.hex;
    try {
      return await this.db[t.modelo].update({ where: { id }, data });
    } catch (e) {
      if (ehDuplicado(e)) throw erro(400, 'Já existe um cadastro com esse nome.');
      throw e;
    }
  }

  @Delete('cadastros/:tabela/:id')
  async apagarCadastro(@Param('tabela') tabela: string, @Param('id') id: string) {
    const t = TABELAS[tabela];
    if (!t) throw erro(404, 'Cadastro não encontrado.');
    const usados = await this.db.prodMovimento.count({ where: { [t.campoMov]: id } });
    if (usados) {
      await this.db[t.modelo].update({ where: { id }, data: { [t.campoAtivo]: false } });
      return { ok: true, desativado: true };
    }
    await this.db[t.modelo].delete({ where: { id } });
    return { ok: true, desativado: false };
  }

  // ---------- saldo ----------
  private async saldos(): Promise<Map<string, number>> {
    const grupos = await this.db.prodMovimento.groupBy({ by: ['modelo_id', 'cor_id', 'tipo'], _sum: { quantidade: true } });
    const m = new Map<string, number>();
    for (const g of grupos) {
      const k = `${g.modelo_id}|${g.cor_id}`;
      m.set(k, (m.get(k) || 0) + (g.tipo === 'entrada' ? 1 : -1) * (g._sum.quantidade || 0));
    }
    return m;
  }

  @Get('estoque')
  async estoque() {
    const h = hoje();
    const ini14 = isoData(somarDias(parseData(h), -13));
    const ini7 = isoData(somarDias(parseData(h), -6));
    const iniSaida = isoData(somarDias(parseData(h), -(JANELA_SAIDA - 1)));
    const [modelos, cores, impressoras, saldos, recentes, saidas] = await Promise.all([
      this.db.prodModelo.findMany({ orderBy: { nome: 'asc' } }),
      this.db.prodCor.findMany({ orderBy: { nome: 'asc' } }),
      this.db.prodImpressora.findMany({ orderBy: { nome: 'asc' } }),
      this.saldos(),
      this.db.prodMovimento.findMany({ where: { data: { gte: ini14 } } }),
      // saída "de verdade" (montagem/venda e uso interno) para a média diária; defeito e ajuste não contam
      this.db.prodMovimento.groupBy({
        by: ['modelo_id', 'cor_id'], where: { tipo: 'baixa', motivo: { in: ['montagem', 'uso_interno'] }, data: { gte: iniSaida } }, _sum: { quantidade: true },
      }),
    ]);
    const modeloPor = new Map(modelos.map((x: any) => [x.id, x]));
    const corPor = new Map(cores.map((x: any) => [x.id, x]));
    const saidaPor = new Map<string, number>(saidas.map((g: any) => [`${g.modelo_id}|${g.cor_id}`, g._sum.quantidade || 0]));

    const itens: any[] = [];
    for (const [k, saldo] of saldos) {
      const [mid, cid] = k.split('|');
      const mo: any = modeloPor.get(mid);
      const co: any = corPor.get(cid);
      const deHoje = recentes.filter((r: any) => r.data === h && r.modelo_id === mid && r.cor_id === cid);
      const media = Math.round(((saidaPor.get(k) || 0) / JANELA_SAIDA) * 10) / 10;
      itens.push({
        modelo_id: mid, modelo: mo?.nome || '?', cor_id: cid, cor: co?.nome || '?', hex: co?.hex || '',
        saldo,
        // média de vasos que saem por dia e para quantos dias o saldo dá (null = sem saída no período)
        saida_media_dia: media,
        cobertura_dias: media > 0 ? Math.floor(Math.max(0, saldo) / media) : null,
        produzido_hoje: deHoje.filter((r: any) => r.tipo === 'entrada').reduce((a: number, r: any) => a + r.quantidade, 0),
        baixado_hoje: deHoje.filter((r: any) => r.tipo === 'baixa').reduce((a: number, r: any) => a + r.quantidade, 0),
      });
    }
    itens.sort((a, b) => a.modelo.localeCompare(b.modelo) || a.cor.localeCompare(b.cor));

    const dias: any[] = [];
    for (let i = 13; i >= 0; i--) {
      const d = isoData(somarDias(parseData(h), -i));
      const doDia = recentes.filter((r: any) => r.data === d);
      dias.push({
        data: d,
        produzido: doDia.filter((r: any) => r.tipo === 'entrada').reduce((a: number, r: any) => a + r.quantidade, 0),
        defeito: doDia.filter((r: any) => r.tipo === 'baixa' && r.motivo === 'defeito').reduce((a: number, r: any) => a + r.quantidade, 0),
        montagem: doDia.filter((r: any) => r.tipo === 'baixa' && r.motivo === 'montagem').reduce((a: number, r: any) => a + r.quantidade, 0),
      });
    }
    const porImpressora = impressoras.filter((i: any) => i.ativa).map((i: any) => {
      const ent = recentes.filter((r: any) => r.tipo === 'entrada' && r.impressora_id === i.id);
      return {
        id: i.id, nome: i.nome,
        hoje: ent.filter((r: any) => r.data === h).reduce((a: number, r: any) => a + r.quantidade, 0),
        semana: ent.filter((r: any) => r.data >= ini7).reduce((a: number, r: any) => a + r.quantidade, 0),
      };
    });
    const semImpressora = recentes.filter((r: any) => r.tipo === 'entrada' && !r.impressora_id && r.data >= ini7).reduce((a: number, r: any) => a + r.quantidade, 0);
    const sum = (xs: any[], k: string) => xs.reduce((a, x) => a + x[k], 0);
    const ultimos7 = dias.slice(-7);
    return {
      hoje: h,
      janela_saida_dias: JANELA_SAIDA,
      itens,
      totais: {
        saldo: sum(itens, 'saldo'),
        produzido_hoje: dias[dias.length - 1].produzido,
        baixado_hoje: sum(itens, 'baixado_hoje'),
        defeito_hoje: dias[dias.length - 1].defeito,
        media_7_dias: Math.round(sum(ultimos7, 'produzido') / 7),
        defeito_7_dias: sum(ultimos7, 'defeito'),
        produzido_7_dias: sum(ultimos7, 'produzido'),
        montagem_7_dias: sum(ultimos7, 'montagem'),
      },
      dias,
      por_impressora: porImpressora,
      sem_impressora_7_dias: semImpressora,
    };
  }

  // ---------- lançamentos ----------
  private async validarItens(itens: any[]) {
    const mids = [...new Set(itens.map((i) => i.modelo_id))];
    const cids = [...new Set(itens.map((i) => i.cor_id))];
    if ((await this.db.prodModelo.count({ where: { id: { in: mids } } })) !== mids.length) throw erro(400, 'Modelo não encontrado.');
    if ((await this.db.prodCor.count({ where: { id: { in: cids } } })) !== cids.length) throw erro(400, 'Cor não encontrada.');
  }

  @Post('entradas')
  async entrada(@Body() body: unknown) {
    const b = validar(EntradaIn, body);
    await this.validarItens(b.itens);
    if (b.impressora_id && !(await this.db.prodImpressora.findUnique({ where: { id: b.impressora_id } }))) throw erro(400, 'Impressora não encontrada.');
    const lote = novoId();
    const criado = agora();
    await this.db.prodMovimento.createMany({
      data: b.itens.map((i) => ({
        id: novoId(), tipo: 'entrada', data: b.data, modelo_id: i.modelo_id, cor_id: i.cor_id, quantidade: i.quantidade,
        impressora_id: b.impressora_id || null, responsavel: b.responsavel, observacao: b.observacao, lote, criado_em: criado,
      })),
    });
    return { ok: true, total: b.itens.reduce((a, i) => a + i.quantidade, 0) };
  }

  @Post('baixas')
  async baixa(@Body() body: unknown) {
    const b = validar(BaixaIn, body);
    await this.validarItens(b.itens);
    const saldos = await this.saldos();
    const pedido = new Map<string, number>();
    for (const i of b.itens) pedido.set(`${i.modelo_id}|${i.cor_id}`, (pedido.get(`${i.modelo_id}|${i.cor_id}`) || 0) + i.quantidade);
    const faltas: string[] = [];
    for (const [k, q] of pedido) {
      const s = saldos.get(k) || 0;
      if (q > s) {
        const [mid, cid] = k.split('|');
        const mo = await this.db.prodModelo.findUnique({ where: { id: mid } });
        const co = await this.db.prodCor.findUnique({ where: { id: cid } });
        faltas.push(`${mo?.nome} ${co?.nome}: pediu ${q}, tem ${s}`);
      }
    }
    if (faltas.length) throw erro(400, `Saldo insuficiente de vasos impressos — ${faltas.join('; ')}.`);
    const lote = novoId();
    const criado = agora();
    await this.db.prodMovimento.createMany({
      data: b.itens.map((i) => ({
        id: novoId(), tipo: 'baixa', data: b.data, modelo_id: i.modelo_id, cor_id: i.cor_id, quantidade: i.quantidade, motivo: b.motivo,
        responsavel: b.responsavel, observacao: b.observacao, lote, criado_em: criado,
      })),
    });
    return { ok: true, total: b.itens.reduce((a, i) => a + i.quantidade, 0) };
  }

  @Get('movimentos')
  async movimentos(@Query('inicio') inicio?: string, @Query('fim') fim?: string, @Query('tipo') tipo?: string) {
    const where: any = {};
    if (inicio || fim) where.data = { ...(inicio ? { gte: inicio } : {}), ...(fim ? { lte: fim } : {}) };
    if (tipo === 'entrada' || tipo === 'baixa') where.tipo = tipo;
    const [movs, modelos, cores, impressoras] = await Promise.all([
      this.db.prodMovimento.findMany({ where, orderBy: [{ data: 'desc' }, { criado_em: 'desc' }], take: 1000 }),
      this.db.prodModelo.findMany(), this.db.prodCor.findMany(), this.db.prodImpressora.findMany(),
    ]);
    const nome = (xs: any[]) => new Map(xs.map((x) => [x.id, x]));
    const mo = nome(modelos), co = nome(cores), im = nome(impressoras);
    return movs.map((m: any) => ({
      ...m,
      modelo: (mo.get(m.modelo_id) as any)?.nome || '?',
      cor: (co.get(m.cor_id) as any)?.nome || '?',
      hex: (co.get(m.cor_id) as any)?.hex || '',
      impressora: m.impressora_id ? (im.get(m.impressora_id) as any)?.nome || '' : '',
      motivo_nome: MOTIVOS_BAIXA[m.motivo] || '',
    }));
  }

  @Delete('movimentos/:id')
  async apagar(@Param('id') id: string) {
    const m = await this.db.prodMovimento.findUnique({ where: { id } });
    if (!m) throw erro(404, 'Lançamento não encontrado.');
    if (m.tipo === 'entrada') {
      const s = (await this.saldos()).get(`${m.modelo_id}|${m.cor_id}`) || 0;
      if (s - m.quantidade < 0) throw erro(400, `Não dá para apagar: o saldo ficaria negativo (hoje há ${s} e esta produção tem ${m.quantidade}). Apague antes as baixas desses vasos.`);
    }
    await this.db.prodMovimento.delete({ where: { id } });
    // produção que veio de uma impressão: sem lançamento, a impressão volta a ficar pendente
    if (m.tipo === 'entrada' && !(await this.db.prodMovimento.count({ where: { lote: m.lote } }))) {
      await this.db.prodImpressao.updateMany({ where: { lote: m.lote }, data: { situacao: 'pendente', lote: null } });
    }
    return { ok: true };
  }
}
