import { Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import {
  agora, competencia, diaNoMes, erro, isoData, novoId, parseData, round, soma, somarDias, somarMeses, TOL, validar, zData, zn,
} from '../common/util';

const CartaoIn = z.object({
  nome: z.string().trim().min(1),
  banco: z.string().min(1),
  tipo: z.enum(['PJ', 'Pessoal']),
  dia_fechamento: zn(z.number().int().min(1).max(31)),
  dia_vencimento: zn(z.number().int().min(1).max(31)),
  categoria_pagamento_id: z.string().nullable().optional(),
});
const CompraIn = z.object({
  descricao: z.string().trim().min(1),
  valor_total: zn(z.number().gt(0)),
  parcelas: zn(z.number().int().min(1).max(72)),
  data_compra: zData,
});
const PagarIn = z.object({ data_pagamento: zData });
const VincularIn = z.object({ lancamento_id: z.string() });

/** Gera as parcelas da compra nas faturas certas do cartão. */
export function gerarParcelas(cartao: any, compra: any) {
  const d = parseData(compra.data_compra);
  const ano = d.getUTCFullYear();
  const mes = d.getUTCMonth() + 1;
  // compra depois do fechamento vai para a fatura que fecha no mês seguinte
  const [fa, fm] = d <= diaNoMes(ano, mes, cartao.dia_fechamento) ? [ano, mes] : somarMeses(ano, mes, 1);
  const [va, vm] = cartao.dia_vencimento > cartao.dia_fechamento ? [fa, fm] : somarMeses(fa, fm, 1);
  const n = compra.parcelas;
  const centavos = Math.round(compra.valor_total * 100);
  const base = Math.floor(centavos / n);
  const out = [];
  for (let i = 0; i < n; i++) {
    const [a, m] = somarMeses(va, vm, i);
    const valor = i === n - 1 ? centavos - base * (n - 1) : base;
    out.push({
      id: novoId(), cartao_id: cartao.id, compra_id: compra.id, descricao: compra.descricao, numero: i + 1, total_parcelas: n,
      valor: valor / 100, competencia: competencia(a, m), vencimento: isoData(diaNoMes(a, m, cartao.dia_vencimento)),
      data_compra: compra.data_compra, paga: false, data_pagamento: null,
    });
  }
  return out;
}

@Controller('api/fin/cartoes')
export class CartoesController {
  constructor(private readonly db: PrismaService) {}

  private async getCartao(id: string) {
    const c = await this.db.cartao.findUnique({ where: { id } });
    if (!c) throw erro(404, 'Cartão não encontrado');
    return c;
  }

  private parcelasDaFatura(cartaoId: string, comp: string) {
    return this.db.parcelaCartao.findMany({ where: { cartao_id: cartaoId, competencia: comp }, orderBy: [{ data_compra: 'asc' }, { descricao: 'asc' }] });
  }

  @Get()
  listar() {
    return this.db.cartao.findMany({ orderBy: { nome: 'asc' } });
  }

  @Post()
  async criar(@Body() b: any) {
    const v = validar(CartaoIn, b);
    const doc = { id: novoId(), ...v, nome: v.nome.trim(), categoria_pagamento_id: v.categoria_pagamento_id || null };
    await this.db.cartao.create({ data: doc as any });
    return doc;
  }

  @Put(':id')
  async editar(@Param('id') id: string, @Body() b: any) {
    const v = validar(CartaoIn, b);
    const r = await this.db.cartao.updateMany({ where: { id }, data: { ...v, nome: v.nome.trim(), categoria_pagamento_id: v.categoria_pagamento_id || null } as any });
    if (r.count === 0) throw erro(404, 'Cartão não encontrado');
    return { id };
  }

  @Delete(':id')
  async excluir(@Param('id') id: string) {
    await this.getCartao(id);
    if (await this.db.parcelaCartao.findFirst({ where: { cartao_id: id, paga: true } })) {
      throw erro(400, 'Este cartão tem faturas pagas e não pode ser excluído');
    }
    const lancIds = (await (this.db as any).cartaoLancamento.findMany({ where: { cartao_id: id }, select: { id: true } })).map((x: any) => x.id);
    await this.db.$transaction([
      (this.db as any).anexoCartao.deleteMany({ where: { cartao_lanc_id: { in: lancIds } } }),
      (this.db as any).cartaoLancDocFiscal.deleteMany({ where: { cartao_lanc_id: { in: lancIds } } }),
      (this.db as any).cartaoLancamento.deleteMany({ where: { cartao_id: id } }),
      (this.db as any).cartaoImportacao.deleteMany({ where: { cartao_id: id } }),
      this.db.parcelaCartao.deleteMany({ where: { cartao_id: id } }),
      this.db.compraCartao.deleteMany({ where: { cartao_id: id } }),
      this.db.vinculoFatura.deleteMany({ where: { cartao_id: id } }),
      this.db.cartao.delete({ where: { id } }),
    ]);
    return { ok: true };
  }

  // ---- compras ----
  @Get(':id/compras')
  compras(@Param('id') id: string) {
    return this.db.compraCartao.findMany({ where: { cartao_id: id }, orderBy: { data_compra: 'desc' } });
  }

  @Post(':id/compras')
  async criarCompra(@Param('id') id: string, @Body() b: any) {
    const v = validar(CompraIn, b);
    const cartao = await this.getCartao(id);
    const compra: any = { id: novoId(), cartao_id: id, ...v, descricao: v.descricao.trim(), valor_total: round(v.valor_total, 2), criado_em: agora() };
    const parcelas = gerarParcelas(cartao, compra);
    compra.primeira_fatura = parcelas[0].competencia;
    await this.db.$transaction([this.db.compraCartao.create({ data: compra }), this.db.parcelaCartao.createMany({ data: parcelas })]);
    return compra;
  }

  @Delete('compras/:compraId')
  async excluirCompra(@Param('compraId') compraId: string) {
    if (await this.db.parcelaCartao.findFirst({ where: { compra_id: compraId, paga: true } })) {
      throw erro(400, 'Esta compra tem parcelas em fatura paga e não pode ser excluída');
    }
    const r = await this.db.compraCartao.deleteMany({ where: { id: compraId } });
    if (r.count === 0) throw erro(404, 'Compra não encontrada');
    await this.db.parcelaCartao.deleteMany({ where: { compra_id: compraId } });
    return { ok: true };
  }

  // ---- faturas ----
  @Get(':id/faturas')
  async faturas(@Param('id') id: string) {
    await this.getCartao(id);
    const parcelas = await this.db.parcelaCartao.findMany({ where: { cartao_id: id }, orderBy: [{ data_compra: 'asc' }, { descricao: 'asc' }] });
    const vincs = Object.fromEntries((await this.db.vinculoFatura.findMany({ where: { cartao_id: id } })).map((v) => [v.competencia, v]));
    const lids = Object.values(vincs).map((v) => v.lancamento_id);
    const lancs = Object.fromEntries((lids.length ? await this.db.lancamento.findMany({
      where: { id: { in: lids } }, select: { id: true, data: true, descricao: true, valor: true, conta_id: true },
    }) : []).map((l) => [l.id, l]));
    const grupos: Record<string, any> = {};
    for (const p of parcelas) {
      const g = (grupos[p.competencia] ||= { competencia: p.competencia, vencimento: p.vencimento, parcelas: [] });
      g.parcelas.push(p);
    }
    return Object.keys(grupos).sort().reverse().map((comp) => {
      const g = grupos[comp];
      const ps: any[] = g.parcelas;
      const total = round(soma(ps.map((p) => p.valor)), 2);
      const paga = ps.every((p) => p.paga);
      const algumaPaga = ps.some((p) => p.paga);
      const datas = ps.map((p) => p.data_pagamento).filter(Boolean).sort();
      let status = null;
      let vinculo = null;
      if (algumaPaga) {
        const v = vincs[comp];
        const lanc = v ? lancs[v.lancamento_id] : null;
        if (lanc) {
          const dif = round(Math.abs(lanc.valor) - total, 2);
          status = Math.abs(dif) < TOL ? 'confere' : 'divergente';
          vinculo = { lancamento: lanc, diferenca: dif };
        } else status = 'sem_vinculo';
      }
      return {
        ...g, total, paga, alguma_paga: algumaPaga, total_em_aberto: round(soma(ps.filter((p) => !p.paga).map((p) => p.valor)), 2),
        data_pagamento: datas.length ? datas[datas.length - 1] : null, status_conciliacao: status, vinculo,
      };
    });
  }

  @Post(':id/faturas/:comp/pagar')
  async pagar(@Param('id') id: string, @Param('comp') comp: string, @Body() b: any) {
    const v = validar(PagarIn, b);
    await this.getCartao(id);
    const r = await this.db.parcelaCartao.updateMany({ where: { cartao_id: id, competencia: comp, paga: false }, data: { paga: true, data_pagamento: v.data_pagamento } });
    if (r.count === 0 && !(await this.db.parcelaCartao.findFirst({ where: { cartao_id: id, competencia: comp } }))) throw erro(404, 'Fatura não encontrada');
    return { ok: true, parcelas_pagas: r.count };
  }

  @Get(':id/faturas/:comp/saidas')
  async saidas(@Param('id') id: string, @Param('comp') comp: string, @Query('inicio') inicio?: string, @Query('fim') fim?: string) {
    await this.getCartao(id);
    const ps = await this.parcelasDaFatura(id, comp);
    if (!ps.length) throw erro(404, 'Fatura não encontrada');
    const pagas = ps.map((p) => p.data_pagamento).filter(Boolean).sort();
    const ref = parseData(pagas.length ? pagas[pagas.length - 1] : ps[0].vencimento);
    const lancs: any[] = await this.db.lancamento.findMany({
      where: { valor: { lt: 0 }, data: { gte: inicio || isoData(somarDias(ref, -30)), lte: fim || isoData(somarDias(ref, 30)) } },
      select: { id: true, data: true, descricao: true, documento: true, valor: true, conta_id: true }, orderBy: { data: 'desc' }, take: 2000,
    });
    const contas = Object.fromEntries((await this.db.contaBancaria.findMany({ select: { id: true, nome: true } })).map((c) => [c.id, c.nome]));
    for (const l of lancs) l.conta_nome = contas[l.conta_id] || '';
    return lancs;
  }

  @Post(':id/faturas/:comp/vincular')
  async vincular(@Param('id') id: string, @Param('comp') comp: string, @Body() b: any) {
    const { lancamento_id } = validar(VincularIn, b);
    await this.getCartao(id);
    const ps = await this.parcelasDaFatura(id, comp);
    if (!ps.length || !ps.some((p) => p.paga)) throw erro(400, 'Só é possível vincular uma fatura paga');
    const lanc = await this.db.lancamento.findUnique({ where: { id: lancamento_id } });
    if (!lanc || lanc.valor >= 0) throw erro(400, 'Escolha uma saída do extrato bancário');
    const outro = await this.db.vinculoFatura.findFirst({ where: { lancamento_id, NOT: { cartao_id: id, competencia: comp } } });
    if (outro) {
      const c = await this.db.cartao.findUnique({ where: { id: outro.cartao_id } });
      const [a, m] = outro.competencia.split('-');
      throw erro(409, `Este lançamento já está vinculado à fatura ${m}/${a} do cartão ${c?.nome || ''}`);
    }
    await this.db.vinculoFatura.upsert({
      where: { cartao_id_competencia: { cartao_id: id, competencia: comp } },
      create: { cartao_id: id, competencia: comp, lancamento_id, vinculado_em: agora() },
      update: { lancamento_id, vinculado_em: agora() },
    });
    return { ok: true };
  }

  @Delete(':id/faturas/:comp/vincular')
  async desvincular(@Param('id') id: string, @Param('comp') comp: string) {
    await this.db.vinculoFatura.deleteMany({ where: { cartao_id: id, competencia: comp } });
    return { ok: true };
  }
}
