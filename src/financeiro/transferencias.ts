import { agora, novoId, parseData, difDias, round, TOL } from '../common/util';
import { chaveExata, normalizar, tipoConta } from './texto';

/**
 * Transferências entre contas (categoria "Transferencia entre contas - A > B").
 * Cada transferência fica nas duas contas: um lançamento sai de A e outro entra em B, ligados por par_transf_id.
 * Antes de criar o lançamento da outra conta, procura um igual já existente (mesmo valor, data até 3 dias) para não duplicar.
 */
export const RE_TRANSF = /transfer[eê]ncia(s)? entre contas/i;
export const DIAS_TRANSF = 3;
const simples = (t: string) => normalizar(t).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const PALAVRAS_FRACAS = new Set(['banco', 'do', 'da', 'de', 'conta', 'corrente', 'sa', 's', 'a']);

/** Lados "A" e "B" do nome "Transferencia entre contas - A > B". */
export function ladosDaCategoria(nome: string): [string, string] | null {
  if (!RE_TRANSF.test(nome || '')) return null;
  const depois = nome.replace(/^.*?entre contas\s*[-–:]?\s*/i, '');
  const partes = depois.split(/\s*(?:>|→|->|para)\s*/i).map((x) => x.trim()).filter(Boolean);
  return partes.length === 2 ? [partes[0], partes[1]] : null;
}

/** Nota de 0 a 1 de quanto um texto ("Itau Emps") descreve uma conta. Contas correntes ganham de aplicações. */
function nota(lado: string, conta: any): number {
  const alvo = ` ${simples(`${conta.nome} ${conta.banco}`)} `.replace(/ itau /g, ' itau ');
  const palavras = simples(lado).split(' ').filter((p) => p && !PALAVRAS_FRACAS.has(p));
  if (!palavras.length) return 0;
  const achou = palavras.filter((p) => alvo.includes(` ${p} `) || alvo.includes(` ${p}`)).length;
  if (achou < palavras.length) return 0;
  return 0.5 + (tipoConta(conta) === 'corrente' ? 0.4 : 0) - Math.min(0.1, simples(conta.nome).split(' ').length * 0.01);
}

export function contaDoLado(lado: string, contas: any[]): any | null {
  let melhor: any = null;
  let pontos = 0;
  for (const c of contas) {
    const p = nota(lado, c);
    if (p > pontos) { pontos = p; melhor = c; }
  }
  return melhor;
}

/** Para um lançamento com categoria de transferência, qual é a outra conta. */
export function outraConta(categoriaNome: string, lanc: { conta_id: string; valor: number }, contas: any[]):
  { conta: any | null; motivo?: string } {
  const lados = ladosDaCategoria(categoriaNome);
  if (!lados) return { conta: null, motivo: 'A categoria não está no formato "Transferencia entre contas - Origem > Destino".' };
  const [a, b] = lados.map((l) => contaDoLado(l, contas));
  if (!a || !b) return { conta: null, motivo: `Não achei a conta "${!a ? lados[0] : lados[1]}" entre as contas cadastradas.` };
  if (a.id === b.id) return { conta: null, motivo: 'Origem e destino da categoria são a mesma conta.' };
  if (lanc.conta_id === a.id) return { conta: b };
  if (lanc.conta_id === b.id) return { conta: a };
  return { conta: null, motivo: `Esta categoria é de ${a.nome} para ${b.nome}, mas o lançamento está em outra conta.` };
}

const perto = (d1: string, d2: string) => Math.abs(difDias(parseData(d1), parseData(d2))) <= DIAS_TRANSF;

export type ResultadoTransf =
  | { status: 'nao_e_transferencia' | 'ja_ligado' }
  | { status: 'sem_conta'; motivo: string }
  | { status: 'ligado' | 'criado'; conta: string; data: string; par_id: string };

/**
 * Garante que a transferência exista nas duas contas.
 * db pode ser o Prisma ou uma transação.
 */
export async function sincronizarTransferencia(db: any, lancId: string): Promise<ResultadoTransf> {
  const lanc = await db.lancamento.findUnique({ where: { id: lancId } });
  if (!lanc || !lanc.categoria_id || lanc.transf_par_id) return { status: 'nao_e_transferencia' };
  const cat = await db.categoria.findUnique({ where: { id: lanc.categoria_id } });
  if (!cat || !RE_TRANSF.test(cat.nome)) return { status: 'nao_e_transferencia' };
  if (lanc.par_transf_id && (await db.lancamento.findUnique({ where: { id: lanc.par_transf_id } }))) return { status: 'ja_ligado' };
  const contas = await db.contaBancaria.findMany();
  const { conta, motivo } = outraConta(cat.nome, lanc, contas);
  if (!conta) return { status: 'sem_conta', motivo: motivo! };
  const valorPar = round(-lanc.valor, 2);

  // 1) este lançamento é o extrato real de uma transferência que o sistema já tinha criado automaticamente nesta conta
  const autoAqui = (await db.lancamento.findMany({
    where: { conta_id: lanc.conta_id, id: { not: lanc.id }, hash: { startsWith: 'transfpar|' }, manual: true, par_transf_id: { not: null },
      valor: { gt: lanc.valor - TOL, lt: lanc.valor + TOL } },
  })).filter((m: any) => perto(m.data, lanc.data)).sort((x: any, y: any) => Math.abs(difDias(parseData(x.data), parseData(lanc.data))) - Math.abs(difDias(parseData(y.data), parseData(lanc.data))));
  for (const m of autoAqui) {
    const par = await db.lancamento.findUnique({ where: { id: m.par_transf_id } });
    if (!par || par.conta_id !== conta.id) continue;
    await db.lancamento.delete({ where: { id: m.id } });
    await db.lancamento.update({ where: { id: lanc.id }, data: { par_transf_id: par.id } });
    await db.lancamento.update({ where: { id: par.id }, data: { par_transf_id: lanc.id } });
    return { status: 'ligado', conta: conta.nome, data: par.data, par_id: par.id };
  }

  // 2) o lançamento da outra conta já existe (ex.: extrato do outro banco já importado)
  const candidatos = (await db.lancamento.findMany({
    where: { conta_id: conta.id, par_transf_id: null, transf_par_id: null, valor: { gt: valorPar - TOL, lt: valorPar + TOL } },
    include: { vinculos: true },
  })).filter((c: any) => perto(c.data, lanc.data) && !c.vinculos.length);
  if (candidatos.length) {
    const catIds = [...new Set(candidatos.map((c: any) => c.categoria_id).filter(Boolean))] as string[];
    const cats = new Map<string, string>((catIds.length ? await db.categoria.findMany({ where: { id: { in: catIds } } }) : []).map((c: any) => [c.id, c.nome]));
    const peso = (c: any) => (c.categoria_id === lanc.categoria_id ? 0 : !c.categoria_id ? 1 : RE_TRANSF.test(cats.get(c.categoria_id) || '') ? 2 : 9);
    candidatos.sort((x: any, y: any) => peso(x) - peso(y) || Math.abs(difDias(parseData(x.data), parseData(lanc.data))) - Math.abs(difDias(parseData(y.data), parseData(lanc.data))));
    const c = candidatos[0];
    if (peso(c) < 9) {
      await db.lancamento.update({ where: { id: c.id }, data: { par_transf_id: lanc.id, ...(c.categoria_id ? {} : { categoria_id: lanc.categoria_id, categoria_auto: false }) } });
      await db.lancamento.update({ where: { id: lanc.id }, data: { par_transf_id: c.id } });
      return { status: 'ligado', conta: conta.nome, data: c.data, par_id: c.id };
    }
  }

  // 3) cria o lançamento na outra conta
  const origem = contas.find((c: any) => c.id === lanc.conta_id);
  const descricao = valorPar > 0 ? `Transferência recebida de ${origem?.nome || 'outra conta'}` : `Transferência enviada para ${origem?.nome || 'outra conta'}`;
  const id = novoId();
  await db.lancamento.create({
    data: {
      id, conta_id: conta.id, data: lanc.data, descricao, documento: '', valor: valorPar, hash: `transfpar|${lanc.id}`,
      chave: normalizar(descricao), chave_exata: chaveExata(descricao), categoria_id: lanc.categoria_id, categoria_auto: false,
      observacao: `Criado automaticamente pela transferência de ${origem?.nome || ''} (${lanc.descricao}).`.slice(0, 500),
      importacao_id: null, manual: true, par_transf_id: lanc.id, criado_em: agora(),
    },
  });
  await db.lancamento.update({ where: { id: lanc.id }, data: { par_transf_id: id } });
  return { status: 'criado', conta: conta.nome, data: lanc.data, par_id: id };
}

/** Desfaz a ligação. O lançamento criado automaticamente (e ainda não confirmado por extrato) é apagado junto. */
export async function desligarTransferencia(db: any, lanc: any): Promise<void> {
  if (!lanc?.par_transf_id) return;
  const par = await db.lancamento.findUnique({ where: { id: lanc.par_transf_id } });
  await db.lancamento.updateMany({ where: { id: lanc.id }, data: { par_transf_id: null } });
  if (!par) return;
  if (par.manual && String(par.hash).startsWith('transfpar|')) {
    await db.anexoLancamento.deleteMany({ where: { lancamento_id: par.id } });
    await db.lancamento.delete({ where: { id: par.id } });
  } else {
    await db.lancamento.update({ where: { id: par.id }, data: { par_transf_id: null } });
  }
}

/** Mantém o lançamento automático igual ao original quando o original muda de data ou valor. */
export async function atualizarPar(db: any, lanc: any): Promise<void> {
  if (!lanc?.par_transf_id) return;
  const par = await db.lancamento.findUnique({ where: { id: lanc.par_transf_id } });
  if (!par || !par.manual || !String(par.hash).startsWith('transfpar|')) return;
  await db.lancamento.update({ where: { id: par.id }, data: { data: lanc.data, valor: round(-lanc.valor, 2), categoria_id: lanc.categoria_id } });
}

export const mensagemTransf = (r: ResultadoTransf | null): string | null => {
  if (!r) return null;
  if (r.status === 'criado') return `Transferência lançada também em ${r.conta}.`;
  if (r.status === 'ligado') return `Ligada ao lançamento que já existia em ${r.conta} (${r.data.split('-').reverse().join('/')}), sem duplicar.`;
  if (r.status === 'sem_conta') return `Não criei o lançamento na outra conta: ${r.motivo}`;
  return null;
};
