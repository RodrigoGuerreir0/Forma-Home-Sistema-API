import { round } from '../common/util';

/**
 * Soma dos itens das notas de venda por produto (pelo SKU ligado em produtos_skus).
 * Usado no painel de CMV (receita por produto) e na margem de cada produto (preço médio de venda).
 * - soBaixadas: só as notas que já deram baixa no estoque (como o painel de CMV compara receita × CMV);
 *   sem ela, todas as notas de venda autorizadas.
 */
export async function vendasPorProdutoLigado(
  db: any,
  f: { inicio?: string; fim?: string; soBaixadas?: boolean } = {},
): Promise<Map<string, { valor: number; unidades: number }>> {
  const conds: string[] = ["n.tipo = 'venda'", f.soBaixadas ? "n.estoque_status = 'baixada'" : "n.situacao = 'autorizada'"];
  const params: any[] = [];
  if (f.inicio) { conds.push('n.data_emissao >= ?'); params.push(f.inicio); }
  if (f.fim) { conds.push('n.data_emissao <= ?'); params.push(f.fim); }
  const linhas: any[] = await db.$queryRawUnsafe(
    `SELECT s.produto_id AS produto_id, SUM(i.valor_total) AS valor, SUM(i.quantidade) AS unidades
       FROM notas_venda_itens i JOIN notas_venda n ON n.id = i.nota_id JOIN produtos_skus s ON s.codigo = i.codigo
      WHERE ${conds.join(' AND ')}
      GROUP BY s.produto_id`, ...params);
  return new Map(linhas.map((l: any) => [l.produto_id, { valor: round(Number(l.valor) || 0, 2), unidades: Number(l.unidades) || 0 }]));
}
