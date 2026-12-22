import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { round } from '../common/util';

type Db = Prisma.TransactionClient | PrismaService;
type Item = { id: string; conta_id: string; data: string };

/**
 * Saldo da conta bancária depois de cada lançamento, como no extrato do banco.
 * Vale o saldo real da conta: saldo inicial + todos os lançamentos dela até ali (inclusive os anteriores
 * ao período e os escondidos por busca/categoria/situação), na mesma ordem da lista (data, criado_em, id).
 * Devolve { id do lançamento: saldo após }.
 */
export async function saldoAposPorConta(db: Db, itens: Item[]): Promise<Record<string, number>> {
  if (!itens.length) return {};
  const contaIds = [...new Set(itens.map((i) => i.conta_id))];
  let min = itens[0].data;
  let max = itens[0].data;
  for (const i of itens) {
    if (i.data < min) min = i.data;
    if (i.data > max) max = i.data;
  }
  const contas = await db.contaBancaria.findMany({ where: { id: { in: contaIds } }, select: { id: true, saldo_inicial: true } });
  const saldo: Record<string, number> = Object.fromEntries(contas.map((c) => [c.id, c.saldo_inicial || 0]));
  const antes = await db.lancamento.groupBy({ by: ['conta_id'], where: { conta_id: { in: contaIds }, data: { lt: min } }, _sum: { valor: true } });
  for (const a of antes) saldo[a.conta_id] = (saldo[a.conta_id] || 0) + (a._sum.valor || 0);
  const todos = await db.lancamento.findMany({
    where: { conta_id: { in: contaIds }, data: { gte: min, lte: max } },
    select: { id: true, conta_id: true, valor: true },
    orderBy: [{ data: 'asc' }, { criado_em: 'asc' }, { id: 'asc' }],
  });
  const out: Record<string, number> = {};
  for (const l of todos) {
    saldo[l.conta_id] = (saldo[l.conta_id] || 0) + l.valor;
    out[l.id] = round(saldo[l.conta_id], 2);
  }
  return out;
}
