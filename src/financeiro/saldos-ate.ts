import { Controller, Get, Query } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { erro, hoje, round, soma } from '../common/util';
import { tipoConta } from './texto';

/** Saldo de uma conta numa data: mesmo cálculo do saldo atual (saldo inicial + soma dos lançamentos), só até a data. */
export type SaldoConta = { conta_id: string; nome: string; banco: string | null; tipo: string; saldo: number };
export type SaldosAte = { ate: string; atual: boolean; total: number; total_corrente: number; contas: SaldoConta[] };

/**
 * Saldo de cada conta ao fim do dia `ate` (AAAA-MM-DD, inclusive), maior saldo primeiro.
 * Quando `ate` é hoje ou depois, devolve exatamente o saldo atual (mesma conta do contasComSaldo: todos os
 * lançamentos, sem corte de data) e `ate` volta como hoje.
 */
export async function saldosAte(db: PrismaService, ate: string): Promise<SaldosAte> {
  const h = hoje();
  const atual = ate >= h;
  const contas = await db.contaBancaria.findMany({ orderBy: { nome: 'asc' } });
  const rows = await db.lancamento.groupBy({ by: ['conta_id'], _sum: { valor: true }, where: atual ? {} : { data: { lte: ate } } });
  const mov = Object.fromEntries(rows.map((x) => [x.conta_id, x._sum.valor || 0]));
  const lista: SaldoConta[] = contas
    .map((c) => ({ conta_id: c.id, nome: c.nome, banco: c.banco ?? null, tipo: tipoConta(c), saldo: round(c.saldo_inicial + (mov[c.id] || 0)) }))
    .sort((a, b) => b.saldo - a.saldo);
  return {
    ate: atual ? h : ate,
    atual,
    total: round(soma(lista.map((c) => c.saldo))),
    total_corrente: round(soma(lista.filter((c) => c.tipo !== 'aplicacao').map((c) => c.saldo))),
    contas: lista,
  };
}

/** Último dia do mês AAAA-MM. */
export function fimDoMesIso(mes: string): string {
  const [a, m] = mes.split('-').map(Number);
  const d = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return `${mes}-${String(d).padStart(2, '0')}`;
}

/** Data de corte do saldo de um mês: o último dia do mês, ou hoje se o mês é o atual (ou futuro). */
export function corteDoMes(mes: string): string {
  const fim = fimDoMesIso(mes);
  const h = hoje();
  return fim < h ? fim : h;
}

@Controller('api/fin')
export class SaldosAteController {
  constructor(private readonly db: PrismaService) {}

  /** GET /api/fin/saldos?ate=AAAA-MM-DD (ou ?mes=AAAA-MM: fim do mês; mês atual = hoje). Sem parâmetro: hoje. */
  @Get('saldos')
  saldos(@Query('ate') ate?: string, @Query('mes') mes?: string) {
    if (ate && !/^\d{4}-\d{2}-\d{2}$/.test(ate)) throw erro(400, 'Data inválida: use AAAA-MM-DD');
    if (mes && !/^\d{4}-\d{2}$/.test(mes)) throw erro(400, 'Mês inválido: use AAAA-MM');
    return saldosAte(this.db, ate || (mes ? corteDoMes(mes) : hoje()));
  }
}
