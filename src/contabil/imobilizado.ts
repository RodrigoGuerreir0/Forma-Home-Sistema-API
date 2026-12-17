import { Body, Controller, Delete, Get, Param, Post, Put, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { PrismaService } from '../prisma.service';
import { agora, erro, hoje, novoId, round, validar, zData, zn } from '../common/util';
import { normalizar } from '../financeiro/texto';
import { ANALITICAS, RE_IMOBILIZADO, VIDA_UTIL, sugerirConta } from './plano';
import { lerAnexo } from '../cartoes/cartao-extrato';
import { TIPOS_ANEXO } from '../common/anexos';

export const CONTAS_IMOB = ANALITICAS.filter((c) => RE_IMOBILIZADO.test(c.codigo)).map((c) => ({ codigo: c.codigo, nome: c.nome, vida: VIDA_UTIL[c.codigo] || 10 }));
const RE_PARCELA = /\s*[-–]?\s*parcela\s*(\d+)\s*\/\s*(\d+)\s*$/i;

const mesIdx = (iso: string) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
const fimDoMes = (mes: string) => { const [a, m] = mes.split('-').map(Number); return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10); };
const mesDe = (idx: number) => `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;

/** Depreciação linear (CPC 27): começa no mês seguinte à aquisição; conta só meses já encerrados até a data. */
export function calcularDepreciacao(a: { valor: number; valor_residual?: number; vida_util_anos: number; data_aquisicao: string; data_baixa?: string | null }, ate: string) {
  const total = Math.round(Math.max(1, a.vida_util_anos) * 12);
  const mensal = Math.max(0, (a.valor - (a.valor_residual || 0)) / total);
  const inicio = mesIdx(a.data_aquisicao) + 1;
  let ultimo = mesIdx(ate) - (fimDoMes(ate.slice(0, 7)) <= ate ? 0 : 1); // último mês encerrado
  if (a.data_baixa) ultimo = Math.min(ultimo, mesIdx(a.data_baixa));
  const meses = Math.max(0, Math.min(total, ultimo - inicio + 1));
  const acumulada = round(mensal * meses, 2);
  return {
    mensal: round(mensal, 2), meses, meses_total: total, acumulada, liquido: round(a.valor - acumulada, 2),
    percentual: a.valor > 0 ? Math.min(100, round((acumulada / (a.valor - (a.valor_residual || 0) || 1)) * 100, 1)) : 0,
    inicio: mesDe(inicio), fim: mesDe(inicio + total - 1),
  };
}


const addMeses = (iso: string, n: number) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };

/**
 * Junta as parcelas de uma mesma compra no cartão (um bem só).
 * Chave: cartão + nº de parcelas + valor da parcela em reais + mês da compra — não usa a descrição,
 * então renomear a linha ou a última parcela vir com centavos diferentes não cria outro bem.
 */
export function agruparCartao(linhas: any[]) {
  const grupos: any[] = [];
  const porLinha = new Map<string, any>();
  const baldes = new Map<string, any[]>();
  for (const l of linhas) {
    const m = String(l.descricao || '').match(RE_PARCELA);
    if (!m || Number(m[2]) <= 1) {
      const g = { oid: `cartao|${l.id}`, cartao_id: l.cartao_id, linhas: [l], n: 1, parcela: -l.valor, valor: round(-l.valor, 2), data: l.data, desc: String(l.descricao).replace(RE_PARCELA, '').trim(), categoria_id: l.categoria_id };
      grupos.push(g); porLinha.set(l.id, { g, i: 1 });
      continue;
    }
    const k = `${l.cartao_id}|${m[2]}`;
    (baldes.get(k) || baldes.set(k, []).get(k)!).push({ l, i: Number(m[1]), n: Number(m[2]) });
  }
  const mediana = (c: any[]) => { const v = c.map((x) => -x.l.valor).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
  const usadas = new Map<string, number>();
  for (const [k, xs] of baldes) {
    const clusters: any[][] = [];
    // lançamentos manuais: cada compra tem o seu código (compra_id) — mesmo com centavos diferentes na última parcela, é um bem só
    const porCompra = new Map<string, any[]>();
    for (const x of xs) if (x.l.compra_id) (porCompra.get(x.l.compra_id) || porCompra.set(x.l.compra_id, []).get(x.l.compra_id)!).push(x);
    for (const c of porCompra.values()) {
      const mesmaData = c.every((x) => x.l.data === c[0].l.data);
      for (const x of c) x.compra = mesmaData ? x.l.data : addMeses(x.l.data, -(x.i - 1));
      c.sort((a, b) => a.i - b.i);
      clusters.push(c);
    }
    // linhas importadas do banco: cada uma vai para a compra de valor parecido (até 3%), até 45 dias, que ainda não tem aquela parcela
    const soltas = xs.filter((y) => !y.l.compra_id);
    const mesmaData = soltas.every((x) => x.l.data === soltas[0]?.l.data);
    for (const x of soltas) x.compra = mesmaData ? x.l.data : addMeses(x.l.data, -(x.i - 1));
    soltas.sort((a, b) => (a.compra < b.compra ? -1 : a.compra > b.compra ? 1 : a.i - b.i));
    for (const x of soltas) {
      const c = clusters.find((c) => !c[0].l.compra_id && Math.abs(Date.parse(x.compra) - Date.parse(c[0].compra)) <= 45 * 864e5 && !c.some((y) => y.i === x.i)
        && Math.abs(-x.l.valor - mediana(c)) <= Math.max(2, mediana(c) * 0.03));
      if (c) c.push(x); else clusters.push([x]);
    }
    clusters.sort((a, b) => (a[0].compra < b[0].compra ? -1 : a[0].compra > b[0].compra ? 1 : String(a[0].l.compra_id || '').localeCompare(String(b[0].l.compra_id || ''))));
    for (const c of clusters) {
      const n = c[0].n;
      const valores = c.map((x) => -x.l.valor);
      const tipica = mediana(c);
      const faltam = Math.max(0, n - new Set(c.map((x) => x.i)).size);
      const primeira = c.reduce((a, b) => (a.i <= b.i ? a : b));
      const base = `cartao2|${k}|${Math.round(tipica)}|${c[0].compra.slice(0, 7)}`;
      const seq = usadas.get(base) || 0;
      usadas.set(base, seq + 1);
      const g = {
        oid: seq ? `${base}|${seq + 1}` : base, cartao_id: primeira.l.cartao_id, linhas: c.map((x) => x.l), n, parcela: tipica,
        valor: round(valores.reduce((a, b) => a + b, 0) + faltam * tipica, 2), data: c[0].compra,
        desc: String(primeira.l.descricao).replace(RE_PARCELA, '').trim(), categoria_id: primeira.l.categoria_id,
      };
      grupos.push(g);
      for (const x of c) porLinha.set(x.l.id, { g, i: x.i });
    }
  }
  return { grupos, porLinha };
}

/** Nome do bem a partir da categoria ("Imobilizado - Impressora X" vira "Impressora X"). */
function nomeDoBem(categoria: string, descricao: string) {
  const c = (categoria || '').replace(/^(imobilizado|investimentos?|ativo)\s*[-–:]\s*/i, '').trim();
  return c && !/^(imobilizado|investimentos?)$/i.test(c) ? c : (descricao || 'Bem do imobilizado').replace(RE_PARCELA, '').trim();
}

/**
 * Identifica os bens: todo pagamento do extrato bancário ou compra no cartão classificado numa categoria ligada a uma conta
 * de imobilizado (1.2.3.xx) vira um bem. Compras parceladas no cartão viram um bem só (valor da parcela × nº de parcelas).
 */
export async function sincronizarImobilizado(prisma: PrismaService) {
  const db: any = prisma;
  const cats: any[] = await db.categoria.findMany();
  const escolhas = new Map<string, string>((await db.contabilMapa.findMany()).map((m: any) => [m.categoria_id, m.conta]));
  const contaCat = new Map<string, { conta: string; nome: string }>();
  for (const c of cats) {
    const conta = escolhas.get(c.id) || sugerirConta(c.nome, c.sistema);
    if (RE_IMOBILIZADO.test(conta)) contaCat.set(c.id, { conta, nome: c.nome });
  }
  const ids = [...contaCat.keys()];
  const existentes: any[] = await db.ativoImobilizado.findMany({ where: { origem: { in: ['banco', 'cartao'] } } });
  const porOrigem = new Map(existentes.map((a) => [a.origem_id, a]));
  // bens que vieram da nota fiscal (Importar XML) e ainda não foram ligados ao pagamento
  const daNota: any[] = await db.ativoImobilizado.findMany({ where: { origem: 'nf', situacao: 'ativo' } });
  const ligados = new Set<string>();
  const dias = (a: string, b: string) => (Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 864e5;
  /** O pagamento é da nota já cadastrada? (mesmo valor, até 15 dias antes e 120 depois da emissão) → junta, em vez de criar outro bem. */
  const juntarComNota = async (origem: string, oid: string, valor: number, data: string, desc: string) => {
    const nf = daNota.filter((n) => !ligados.has(n.id) && Math.abs(n.valor - valor) <= Math.max(1, n.valor * 0.01) && dias(data, n.data_aquisicao) >= -15 && dias(data, n.data_aquisicao) <= 120)
      .sort((x, y) => Math.abs(dias(data, x.data_aquisicao)) - Math.abs(dias(data, y.data_aquisicao)))[0];
    if (!nf) return false;
    ligados.add(nf.id);
    await db.ativoImobilizado.update({ where: { id: nf.id }, data: { origem, origem_id: oid, origem_descricao: `${nf.origem_descricao} · pago: ${desc}`.slice(0, 255) } });
    return true;
  };
  const vistos = new Set<string>();
  const novos: any[] = [];
  const criado = agora();
  const novo = (origem: string, origemId: string, cat: { conta: string; nome: string }, valor: number, data: string, desc: string) => ({
    id: novoId(), descricao: nomeDoBem(cat.nome, desc).slice(0, 255), conta: cat.conta, valor: round(valor, 2), data_aquisicao: data,
    vida_util_anos: VIDA_UTIL[cat.conta] || 10, valor_residual: 0, origem, origem_id: origemId, origem_descricao: desc.slice(0, 255),
    contrapartida: 'abertura', editado: false, situacao: 'ativo', criado_em: criado,
  });
  if (ids.length) {
    // extrato bancário
    const lancs: any[] = await db.lancamento.findMany({ where: { categoria_id: { in: ids }, valor: { lt: 0 }, transf_par_id: null }, select: { id: true, data: true, descricao: true, valor: true, categoria_id: true } });
    for (const l of lancs) {
      const oid = `banco|${l.id}`;
      vistos.add(oid);
      const a = porOrigem.get(oid);
      if (!a) { if (!(await juntarComNota('banco', oid, -l.valor, l.data, l.descricao))) novos.push(novo('banco', oid, contaCat.get(l.categoria_id)!, -l.valor, l.data, l.descricao)); }
      else if (a.nf_chave) continue;
      else if (!a.editado && (Math.abs(a.valor + l.valor) > 0.005 || a.data_aquisicao !== l.data)) await db.ativoImobilizado.update({ where: { id: a.id }, data: { valor: round(-l.valor, 2), data_aquisicao: l.data } });
    }
    // cartão de crédito (parcelas da mesma compra = um bem)
    const linhas: any[] = await db.cartaoLancamento.findMany({ where: { categoria_id: { in: ids }, valor: { lt: 0 }, pagamento: false }, orderBy: { data: 'asc' } });
    const { grupos } = agruparCartao(linhas);
    const novasChaves = new Set(grupos.map((g: any) => g.oid));
    const usadosAntigos = new Set<string>();
    for (const g of grupos) {
      g.cat = contaCat.get(g.categoria_id)!;
      const data = g.data;
      const valor = g.valor;
      let a = porOrigem.get(g.oid);
      if (!a && g.n > 1) {
        // bem criado com a chave antiga (que dependia da descrição): reaproveita, preferindo o que você já editou
        const cands = existentes.filter((e) => e.origem === 'cartao' && !novasChaves.has(e.origem_id) && !usadosAntigos.has(e.id)).filter((e) => {
          const p = String(e.origem_id).split('|');
          return p.length === 5 && p[1] === g.cartao_id && Number(p[4]) === g.n && Math.abs(Number(p[3]) / 100 - g.parcela) <= 1.5;
        }).sort((x, y) => Number(y.editado) - Number(x.editado) || Math.abs(Date.parse(x.data_aquisicao) - Date.parse(data)) - Math.abs(Date.parse(y.data_aquisicao) - Date.parse(data)));
        if (cands.length) {
          a = cands[0];
          usadosAntigos.add(a.id);
          await db.ativoImobilizado.update({ where: { id: a.id }, data: { origem_id: g.oid } });
          porOrigem.delete(a.origem_id); a.origem_id = g.oid; porOrigem.set(g.oid, a);
        }
      }
      vistos.add(g.oid);
      if (!a) { if (!(await juntarComNota('cartao', g.oid, valor, data, g.desc))) novos.push(novo('cartao', g.oid, g.cat, valor, data, g.n > 1 ? `${g.desc} (${g.n}× de R$ ${g.parcela.toFixed(2).replace('.', ',')})` : g.desc)); }
      else if (a.nf_chave) continue;
      else if (!a.editado && (Math.abs(a.valor - valor) > 0.005 || a.data_aquisicao !== data)) await db.ativoImobilizado.update({ where: { id: a.id }, data: { valor: round(valor, 2), data_aquisicao: data } });
    }
  }
  if (novos.length) await db.ativoImobilizado.createMany({ data: novos, skipDuplicates: true });
  // pagamento que deixou de ser imobilizado: o bem automático (não editado e não baixado) sai da lista
  // bem da nota cujo pagamento deixou de ser imobilizado: volta a ser só da nota
  const voltaNota = existentes.filter((a) => !vistos.has(a.origem_id) && a.nf_chave);
  for (const a of voltaNota) await db.ativoImobilizado.update({ where: { id: a.id }, data: { origem: 'nf', origem_id: a.nf_origem_id, origem_descricao: String(a.origem_descricao).split(' · pago:')[0] } });
  const orfaos = existentes.filter((a) => !vistos.has(a.origem_id) && !a.nf_chave);
  const remover = orfaos.filter((a) => (!a.editado && a.situacao === 'ativo') || a.situacao === 'excluido').map((a) => a.id);
  if (remover.length) await db.ativoImobilizado.deleteMany({ where: { id: { in: remover } } });
  return { novos: novos.length, sem_origem: orfaos.filter((a) => !remover.includes(a.id)).map((a) => a.id) };
}

const AtivoIn = z.object({
  descricao: z.string().trim().min(1).max(255),
  conta: z.string().regex(/^1\.2\.3\.0\d$/),
  valor: zn(z.number().gt(0)).optional(),
  data_aquisicao: zData.optional(),
  vida_util_anos: zn(z.number().gt(0).max(100)),
  valor_residual: zn(z.number().min(0)).default(0),
  fornecedor: z.string().max(255).default(''),
  nota_fiscal: z.string().max(60).default(''),
  numero_patrimonio: z.string().max(40).default(''),
  localizacao: z.string().max(120).default(''),
  observacao: z.string().max(500).default(''),
  contrapartida: z.enum(['abertura', 'socio', 'fornecedor']).default('abertura'),
});
const BaixaIn = z.object({ data_baixa: zData, motivo_baixa: z.enum(['venda', 'descarte', 'perda', 'doacao']), valor_baixa: zn(z.number().min(0)).default(0) });

@Controller('api/contabil/imobilizado')
export class ImobilizadoController {
  constructor(private readonly prisma: PrismaService) {}
  private get db(): any { return this.prisma as any; }

  private async lista(ate: string) {
    const sync = await sincronizarImobilizado(this.prisma);
    const ativos: any[] = await this.db.ativoImobilizado.findMany({ orderBy: [{ data_aquisicao: 'asc' }, { criado_em: 'asc' }] });
    const semOrigem = new Set(sync.sem_origem);
    const nomes = Object.fromEntries(ANALITICAS.map((c) => [c.codigo, c.nome]));
    const qtdAnexos: Record<string, number> = {};
    for (const g of await this.db.anexoImobilizado.groupBy({ by: ['ativo_id'], _count: { _all: true } })) qtdAnexos[g.ativo_id] = g._count._all;
    const itens = ativos.filter((a) => a.situacao !== 'excluido').map((a) => ({ ...a, conta_nome: nomes[a.conta] || a.conta, origem_removida: semOrigem.has(a.id), dep: calcularDepreciacao(a, ate), anexos_qtd: qtdAnexos[a.id] || 0 }));
    // bens dos saldos de abertura (cadastrados em Contabilidade › Saldos de abertura)
    const cfg = await this.db.config.findUnique({ where: { id: 'contabil' } });
    const inicio = (cfg?.dados as any)?.inicio || '2026-08-01';
    const abertura: any[] = await this.db.contabilAbertura.findMany({ where: { tipo: 'imobilizado' } });
    for (const a of abertura) {
      const x = { valor: a.valor, vida_util_anos: a.vida_util_anos || VIDA_UTIL[a.conta] || 10, data_aquisicao: a.data_aquisicao || inicio, valor_residual: 0 };
      itens.push({
        id: `abertura|${a.id}`, descricao: a.descricao, conta: a.conta, conta_nome: nomes[a.conta] || a.conta, valor: a.valor, data_aquisicao: x.data_aquisicao,
        vida_util_anos: x.vida_util_anos, valor_residual: 0, origem: 'abertura', situacao: 'ativo', editado: true, dep: calcularDepreciacao(x, ate),
        fornecedor: '', nota_fiscal: '', numero_patrimonio: '', localizacao: '', observacao: 'Cadastrado em Saldos de abertura', origem_descricao: '',
      });
    }
    return { itens, novos: sync.novos };
  }

  @Get()
  async painel(@Query('ate') ateQ?: string) {
    const ate = ateQ && /^\d{4}-\d{2}-\d{2}$/.test(ateQ) ? ateQ : hoje();
    const { itens, novos } = await this.lista(ate);
    const ativos = itens.filter((i) => i.situacao === 'ativo');
    const soma = (xs: number[]) => round(xs.reduce((s, x) => s + x, 0), 2);
    // projeção do valor contábil e da depreciação mensal (12 meses para trás e 24 para frente)
    const base = mesIdx(ate);
    const serie = [];
    for (let i = -11; i <= 24; i++) {
      const mes = mesDe(base + i);
      const fim = fimDoMes(mes);
      let liquido = 0, depMes = 0, custo = 0;
      for (const a of itens) {
        if (a.data_aquisicao > fim) continue;
        if (a.data_baixa && a.data_baixa < `${mes}-01`) continue;
        const d = calcularDepreciacao(a, fim);
        const antes = calcularDepreciacao(a, fimDoMes(mesDe(base + i - 1)));
        custo += a.valor; liquido += d.liquido; depMes += d.acumulada - antes.acumulada;
      }
      serie.push({ mes, custo: round(custo, 2), liquido: round(liquido, 2), depreciacao: round(depMes, 2), futuro: i > 0 });
    }
    const grupos = CONTAS_IMOB.map((c) => {
      const xs = ativos.filter((a) => a.conta === c.codigo);
      return { conta: c.codigo, nome: c.nome, vida: c.vida, qtd: xs.length, custo: soma(xs.map((a) => a.valor)), liquido: soma(xs.map((a) => a.dep.liquido)) };
    }).filter((g) => g.qtd > 0);
    return {
      ate, novos, itens, grupos, serie, contas: CONTAS_IMOB,
      resumo: {
        qtd: ativos.length, custo: soma(ativos.map((a) => a.valor)), acumulada: soma(ativos.map((a) => a.dep.acumulada)), liquido: soma(ativos.map((a) => a.dep.liquido)),
        mensal: soma(ativos.filter((a) => a.dep.meses < a.dep.meses_total).map((a) => a.dep.mensal)),
        revisar: itens.filter((i) => !i.editado && i.situacao === 'ativo').length, baixados: itens.filter((i) => i.situacao === 'baixado').length,
        totalmente_depreciados: ativos.filter((a) => a.dep.meses >= a.dep.meses_total).length,
      },
    };
  }

  @Post()
  async criar(@Body() b: any) {
    const v = validar(AtivoIn, b);
    if (!v.valor || !v.data_aquisicao) throw erro(400, 'Informe o valor e a data de aquisição');
    const doc = { id: novoId(), ...v, valor: round(v.valor, 2), valor_residual: round(v.valor_residual, 2), origem: 'manual', origem_id: null, origem_descricao: '', editado: true, situacao: 'ativo', criado_em: agora() };
    await this.db.ativoImobilizado.create({ data: doc });
    return doc;
  }

  @Put(':id')
  async editar(@Param('id') id: string, @Body() b: any) {
    const v = validar(AtivoIn, b);
    const a = await this.db.ativoImobilizado.findUnique({ where: { id } });
    if (!a) throw erro(404, 'Bem não encontrado');
    const data: any = { ...v, valor_residual: round(v.valor_residual, 2), editado: true };
    if (a.origem === 'manual') { if (v.valor) data.valor = round(v.valor, 2); if (v.data_aquisicao) data.data_aquisicao = v.data_aquisicao; }
    else { delete data.valor; delete data.data_aquisicao; delete data.contrapartida; } // valor e data vêm do pagamento
    if (data.valor_residual >= (data.valor ?? a.valor)) throw erro(400, 'O valor residual precisa ser menor que o valor do bem');
    await this.db.ativoImobilizado.update({ where: { id }, data });
    return { id };
  }

  @Post(':id/baixa')
  async baixar(@Param('id') id: string, @Body() b: any) {
    const v = validar(BaixaIn, b);
    const a = await this.db.ativoImobilizado.findUnique({ where: { id } });
    if (!a) throw erro(404, 'Bem não encontrado');
    if (v.data_baixa < a.data_aquisicao) throw erro(400, 'A baixa não pode ser antes da aquisição');
    await this.db.ativoImobilizado.update({ where: { id }, data: { situacao: 'baixado', data_baixa: v.data_baixa, motivo_baixa: v.motivo_baixa, valor_baixa: round(v.valor_baixa, 2), editado: true } });
    return { id };
  }

  @Delete(':id/baixa')
  async desfazerBaixa(@Param('id') id: string) {
    await this.db.ativoImobilizado.update({ where: { id }, data: { situacao: 'ativo', data_baixa: null, motivo_baixa: '', valor_baixa: null } });
    return { id };
  }

  // ---- notas fiscais e documentos do bem ----
  @Get(':id/anexos')
  anexos(@Param('id') id: string) {
    return this.db.anexoImobilizado.findMany({ where: { ativo_id: id }, select: { id: true, tipo: true, nome: true, mime: true, tamanho: true, criado_em: true }, orderBy: { criado_em: 'asc' } });
  }

  @Post(':id/anexos')
  async anexar(@Param('id') id: string, @Body() body: any) {
    const b = validar(z.object({ tipo: z.enum(TIPOS_ANEXO).default('nota'), nome: z.string().trim().min(1).max(255), base64: z.string().min(1) }), body);
    if (!(await this.db.ativoImobilizado.findUnique({ where: { id } }))) throw erro(404, 'Bem não encontrado');
    const a = lerAnexo(b.base64, b.nome);
    const doc = { id: novoId(), ativo_id: id, tipo: b.tipo, nome: a.nome, mime: a.mime, tamanho: a.conteudo.length, criado_em: agora() };
    await this.db.anexoImobilizado.create({ data: { ...doc, conteudo: a.conteudo as any } });
    return doc;
  }

  @Get('anexos/:aid')
  async abrirAnexo(@Param('aid') aid: string, @Query('baixar') baixar: string, @Res() res: any) {
    const a = await this.db.anexoImobilizado.findUnique({ where: { id: aid } });
    if (!a) return res.status(404).json({ detail: 'Anexo não encontrado' });
    const seguro = a.nome.replace(/[^\w.\- ]/g, '_');
    res.set({ 'Content-Type': a.mime, 'Content-Disposition': `${baixar ? 'attachment' : 'inline'}; filename="${seguro}"; filename*=UTF-8''${encodeURIComponent(a.nome)}` });
    res.send(Buffer.from(a.conteudo));
  }

  @Delete('anexos/:aid')
  async excluirAnexo(@Param('aid') aid: string) {
    const r = await this.db.anexoImobilizado.deleteMany({ where: { id: aid } });
    return { ok: !!r.count };
  }

  @Delete(':id')
  async excluir(@Param('id') id: string) {
    const a = await this.db.ativoImobilizado.findUnique({ where: { id } });
    if (!a) return { ok: true };
    if (a.origem !== 'manual' && a.origem !== 'nf') {
      const s = await sincronizarImobilizado(this.prisma);
      if (!s.sem_origem.includes(id) && (await this.db.ativoImobilizado.findUnique({ where: { id } }))) {
        // o pagamento ainda existe e está como imobilizado: o bem fica marcado como excluído (senão voltaria sozinho)
        await this.db.ativoImobilizado.update({ where: { id }, data: { situacao: 'excluido', editado: true } });
        return { ok: true, pagamento_continua: true };
      }
    }
    await this.db.anexoImobilizado.deleteMany({ where: { ativo_id: id } });
    await this.db.ativoImobilizado.deleteMany({ where: { id } });
    return { ok: true };
  }

  @Get('exportar.xlsx')
  async exportar(@Query('ate') ateQ: string, @Res() res: any) {
    const ate = ateQ && /^\d{4}-\d{2}-\d{2}$/.test(ateQ) ? ateQ : hoje();
    const { itens } = await this.lista(ate);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Imobilizado', { views: [{ state: 'frozen', ySplit: 4 }], pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    const cols = ['Nº patrimônio', 'Bem', 'Conta contábil', 'Origem', 'Aquisição', 'Fornecedor', 'NF', 'Vida útil (anos)', 'Taxa a.a.', 'Custo (R$)', 'Depreciação mensal (R$)', 'Meses depreciados', 'Depreciação acumulada (R$)', 'Valor contábil (R$)', 'Situação', 'Anexos'];
    ws.getCell('A1').value = 'Controle do Ativo Imobilizado e Mapa de Depreciação (CPC 27)';
    ws.getCell('A1').font = { size: 14, bold: true };
    ws.getCell('A2').value = `Posição em ${ate.split('-').reverse().join('/')} · depreciação linear a partir do mês seguinte à aquisição · taxas da IN RFB 1.700/2017`;
    ws.getCell('A2').font = { size: 9, color: { argb: 'FF6B7280' } };
    const larg = [13, 38, 30, 11, 11, 26, 10, 10, 9, 14, 14, 10, 16, 15, 12, 9];
    cols.forEach((c, i) => {
      const cel = ws.getCell(4, i + 1);
      cel.value = c; cel.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
      cel.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } };
      cel.alignment = { wrapText: true, vertical: 'middle' };
      ws.getColumn(i + 1).width = larg[i];
    });
    ws.getRow(4).height = 30;
    const ORIG: Record<string, string> = { banco: 'Extrato', cartao: 'Cartão', manual: 'Manual', abertura: 'Abertura', nf: 'Nota fiscal' };
    let r = 4;
    const tot = [0, 0, 0, 0];
    for (const a of itens) {
      r++;
      const vals: any[] = [a.numero_patrimonio || null, a.descricao, `${a.conta} ${a.conta_nome}`, ORIG[a.origem] || a.origem, new Date(`${a.data_aquisicao}T00:00:00Z`), a.fornecedor || null, a.nota_fiscal || null,
        a.vida_util_anos, 1 / a.vida_util_anos, a.valor, a.dep.mensal, a.dep.meses, a.dep.acumulada, a.dep.liquido, a.situacao === 'baixado' ? `Baixado ${String(a.data_baixa).split('-').reverse().join('/')}` : 'Em uso', a.anexos_qtd || null];
      vals.forEach((v, i) => { const c = ws.getCell(r, i + 1); c.value = v; c.font = { size: 10 }; c.border = { bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } } }; });
      ws.getCell(r, 5).numFmt = 'DD/MM/YYYY';
      ws.getCell(r, 9).numFmt = '0.0%';
      for (const c of [10, 11, 13, 14]) ws.getCell(r, c).numFmt = '#,##0.00';
      if (a.situacao === 'ativo') { tot[0] += a.valor; tot[1] += a.dep.mensal; tot[2] += a.dep.acumulada; tot[3] += a.dep.liquido; }
    }
    r++;
    ws.getCell(r, 2).value = 'Totais (bens em uso)';
    [[10, tot[0]], [11, tot[1]], [13, tot[2]], [14, tot[3]]].forEach(([c, v]) => { ws.getCell(r, c).value = round(v, 2); ws.getCell(r, c).numFmt = '#,##0.00'; });
    for (let c = 1; c <= cols.length; c++) { ws.getCell(r, c).font = { bold: true, size: 10 }; ws.getCell(r, c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } }; }
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const nome = `Imobilizado ${ate}.xlsx`;
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${nome}"` });
    res.send(buf);
  }
}
