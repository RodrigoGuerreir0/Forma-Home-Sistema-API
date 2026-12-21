import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { agora, ehDuplicado, erro, fmt, hoje, isoData, novoId, parseData, round, soma, somarDias } from '../common/util';
import { compararCmv, recalcularPeps, recalcularPepsSeguro } from './custo-peps';
import { vendasPorProdutoLigado } from './vendas-por-produto';

export const FATOR_UN: Record<string, number> = { g: 1, kg: 1000, ml: 1, l: 1000, cm: 1, m: 100, un: 1 };
export const FAMILIA_UN: Record<string, string> = { g: 'massa', kg: 'massa', ml: 'volume', l: 'volume', cm: 'comp', m: 'comp', un: 'un' };
const CORTE_PADRAO = 10.0;
const DIAS_PRECO = 180; // janela do preço médio de venda usado na margem do produto

type Tx = Prisma.TransactionClient;

/** Quantas unidades novas valem 1 unidade antiga (null = conversão impossível). */
function fatorTroca(antes: any, unidade: string, embalagemQtd: number | null): number | null {
  if (FAMILIA_UN[antes.unidade] === FAMILIA_UN[unidade]) return FATOR_UN[antes.unidade] / FATOR_UN[unidade];
  const qa = antes.embalagem_qtd || (antes.unidade === 'un' ? 1 : null);
  const qd = embalagemQtd || (unidade === 'un' ? 1 : null);
  return qa && qd ? qd / qa : null;
}

export function movDoc(data: string, tipo: string, insumoId: string | null, quantidade: number, custoUnitario: number, motivo: string,
  extra: { produto_id?: string | null; nota_id?: string | null; quantidade_produto?: number | null; lote_id?: string | null } = {}) {
  return {
    id: novoId(), data, tipo, insumo_id: insumoId, produto_id: extra.produto_id ?? null,
    quantidade, custo_unitario: custoUnitario, custo_total: Math.abs(quantidade) * custoUnitario,
    motivo, nota_id: extra.nota_id ?? null, quantidade_produto: extra.quantidade_produto ?? null, lote_id: extra.lote_id ?? null,
    componente: null as string | null, devolucao_id: null as string | null, unidade_original: null as string | null,
    fator_unidade: null as number | null, criado_em: agora(),
  };
}

export function cortePorUnidade(ficha: any[], insumos: Record<string, any>, valor: number): number {
  let total = 0;
  for (const f of ficha) {
    const ins = insumos[f.insumo_id];
    if (ins && ins.corte_isopor && ins.embalagem_qtd) total += (f.quantidade * valor) / ins.embalagem_qtd;
  }
  return total;
}

@Injectable()
export class EstoqueService {
  constructor(private readonly db: PrismaService) {}

  /** Ao ligar o sistema, refaz os custos pelo PEPS e mostra no log o CMV de cada mês (custo médio × PEPS). */
  async onModuleInit() {
    setTimeout(async () => {
      try {
        const r = await recalcularPeps(this.db);
        console.log('[PEPS] ' + JSON.stringify(r));
        console.log('[PEPS] CMV por mês: ' + JSON.stringify(await compararCmv(this.db)));
      } catch (e: any) { console.log('[PEPS] erro: ' + (e?.message || e)); }
    }, 2000);
  }

  /** Recalcula o custo PEPS (usado pelas outras telas depois de mexer no estoque). */
  recalcularCustos() { return recalcularPeps(this.db); }
  compararCmv() { return compararCmv(this.db); }

  async mapaInsumos(tx: Tx | PrismaService = this.db): Promise<Record<string, any>> {
    const lista = await tx.insumo.findMany();
    return Object.fromEntries(lista.map((i) => [i.id, i]));
  }

  // ---------- Insumos ----------
  async listarInsumos() {
    const itens = await this.db.insumo.findMany({ orderBy: { nome: 'asc' } });
    return itens.map((i) => ({ ...i, valor_estoque: i.estoque_atual * i.custo_medio }));
  }

  async criarInsumo(b: any) {
    const temEmb = !!b.embalagem_qtd;
    const doc = {
      id: novoId(), nome: b.nome.trim(), unidade: b.unidade, estoque_atual: b.estoque_inicial || 0, custo_medio: b.custo_inicial || 0,
      estoque_minimo: b.estoque_minimo, embalagem_nome: temEmb ? (b.embalagem_nome || '').trim() : '', embalagem_qtd: b.embalagem_qtd ?? null,
      unidade_consumo_nome: temEmb ? (b.unidade_consumo_nome || '').trim() : '', corte_isopor: !!(b.corte_isopor && temEmb && b.grupo !== 'uso_consumo'),
      grupo: b.grupo || 'producao',
    };
    await this.db.$transaction(async (tx) => {
      await tx.insumo.create({ data: doc });
      if (doc.estoque_atual > 0) {
        await tx.movimentacao.create({ data: movDoc(hoje(), 'ajuste', doc.id, doc.estoque_atual, doc.custo_medio, 'estoque_inicial') });
      }
    });
    await recalcularPepsSeguro(this.db, [doc.id]);
    return doc;
  }

  async editarInsumo(id: string, b: any) {
    const atual = await this.db.insumo.findUnique({ where: { id } });
    if (!atual) throw erro(404, 'Insumo não encontrado');
    let k = fatorTroca(atual, b.unidade, b.embalagem_qtd ?? null);
    if (k === null) {
      const usado = atual.estoque_atual || (await this.db.fichaTecnica.count({ where: { insumo_id: id } })) ||
        (await this.db.movimentacao.count({ where: { insumo_id: id } }));
      if (!usado) k = 1; // sem estoque, ficha ou histórico: nada a converter
    }
    if (k === null) {
      throw erro(400, `Para trocar ${atual.unidade} por ${b.unidade}, informe a unidade de compra e a quantidade por unidade de compra`);
    }
    const temEmb = !!b.embalagem_qtd;
    const novo = {
      nome: b.nome.trim(), unidade: b.unidade, estoque_minimo: b.estoque_minimo,
      embalagem_nome: temEmb ? (b.embalagem_nome || '').trim() : '', embalagem_qtd: b.embalagem_qtd ?? null,
      unidade_consumo_nome: temEmb ? (b.unidade_consumo_nome || '').trim() : '', corte_isopor: !!(b.corte_isopor && temEmb && b.grupo !== 'uso_consumo'),
      grupo: b.grupo || 'producao',
    };
    if (novo.grupo === 'uso_consumo' && atual.grupo !== 'uso_consumo') {
      const fichas = await this.db.fichaTecnica.findMany({ where: { insumo_id: id }, select: { produto_id: true } });
      if (fichas.length) {
        const nomes = (await this.db.produto.findMany({ where: { id: { in: fichas.map((f) => f.produto_id) } }, select: { nome: true } })).map((p) => p.nome);
        throw erro(400, `Este insumo está na ficha técnica de: ${nomes.join(', ')}. Tire ele da ficha antes de passar para uso e consumo.`);
      }
    }
    if (k === 1) {
      return this.db.insumo.update({ where: { id }, data: novo });
    }
    // troca de unidade: converte estoque, custo e fichas para a nova unidade (histórico fica como está)
    const fator = k;
    const res = await this.db.$transaction(async (tx) => {
      const r = await tx.insumo.updateMany({
        where: { id, unidade: atual.unidade, estoque_atual: atual.estoque_atual, custo_medio: atual.custo_medio },
        data: { ...novo, estoque_atual: atual.estoque_atual * fator, custo_medio: atual.custo_medio / fator },
      });
      if (r.count === 0) throw erro(409, 'O estoque deste insumo mudou enquanto você editava. Tente de novo.');
      await tx.$executeRaw`UPDATE ficha_tecnica SET quantidade = quantidade * ${fator} WHERE insumo_id = ${id}`;
      await tx.$executeRaw`UPDATE mapa_xml SET fator_conversao = fator_conversao * ${fator} WHERE insumo_id = ${id}`;
      await tx.$executeRaw`UPDATE movimentacoes SET unidade_original = ${atual.unidade} WHERE insumo_id = ${id} AND unidade_original IS NULL`;
      await tx.$executeRaw`UPDATE movimentacoes SET fator_unidade = COALESCE(fator_unidade, 1) * ${fator} WHERE insumo_id = ${id}`;
      const fretes = await tx.freteVinculo.findMany();
      for (const fv of fretes) {
        const itens: any[] = (fv.itens as any[]) || [];
        if (!itens.some((x) => x.insumo_id === id)) continue;
        const novos = itens.map((x) => (x.insumo_id === id ? { ...x, estoque: (x.estoque || 0) * fator } : x));
        await tx.freteVinculo.update({ where: { id: fv.id }, data: { itens: novos } });
      }
      return tx.insumo.findUnique({ where: { id } });
    });
    await recalcularPepsSeguro(this.db, [id]);
    return (await this.db.insumo.findUnique({ where: { id } })) ?? res;
  }

  async excluirInsumo(id: string) {
    if (!(await this.db.insumo.findUnique({ where: { id } }))) throw erro(404, 'Insumo não encontrado');
    const vinculos: string[] = [];
    if (await this.db.fichaTecnica.count({ where: { insumo_id: id } })) vinculos.push('ficha técnica de produto');
    if (await this.db.movimentacao.count({ where: { insumo_id: id, motivo: { not: 'estoque_inicial' } } })) {
      vinculos.push('movimentações (notas de compra ou baixas)');
    }
    if (vinculos.length) throw erro(400, 'Não é possível excluir: o insumo está vinculado a ' + vinculos.join(' e '));
    await this.db.$transaction([
      this.db.movimentacao.deleteMany({ where: { insumo_id: id, motivo: 'estoque_inicial' } }),
      this.db.mapaXml.deleteMany({ where: { insumo_id: id } }),
      this.db.insumo.delete({ where: { id } }),
    ]);
    return { ok: true };
  }

  // ---------- Corte do isopor ----------
  async valorCorte(tx: Tx | PrismaService = this.db): Promise<number> {
    const doc = await tx.config.findUnique({ where: { id: 'corte_isopor' } });
    return doc && doc.valor !== null ? doc.valor : CORTE_PADRAO;
  }

  async salvarCorte(valor: number) {
    await this.db.config.upsert({ where: { id: 'corte_isopor' }, create: { id: 'corte_isopor', valor }, update: { valor } });
    return { valor };
  }

  // ---------- Produtos ----------
  async listarProdutos() {
    const insumos = await this.mapaInsumos();
    const corte = await this.valorCorte();
    const produtos = await this.db.produto.findMany({ orderBy: { nome: 'asc' } });
    const fichas = await this.db.fichaTecnica.findMany({ orderBy: { id: 'asc' } });
    // preço médio de venda dos SKUs ligados (últimos DIAS_PRECO dias), para a margem de cada produto
    const desde = isoData(somarDias(parseData(hoje()), -DIAS_PRECO));
    const vendas = await vendasPorProdutoLigado(this.db, { inicio: desde }).catch(() => new Map<string, { valor: number; unidades: number }>());
    return produtos.map((p) => {
      const v = vendas.get(p.id);
      const venda = v && v.unidades > 0 ? { desde, dias: DIAS_PRECO, unidades: round(v.unidades, 3), valor: v.valor, preco_medio: round(v.valor / v.unidades, 2) } : null;
      const ficha = fichas
        .filter((f) => f.produto_id === p.id && insumos[f.insumo_id])
        .map((f) => {
          const ins = insumos[f.insumo_id];
          return {
            insumo_id: ins.id, insumo_nome: ins.nome, unidade: ins.unidade, unidade_consumo: ins.unidade_consumo_nome || ins.unidade,
            quantidade: f.quantidade, custo_medio: ins.custo_medio, custo: f.quantidade * ins.custo_medio,
          };
        });
      const custo_insumos = soma(ficha.map((x) => x.custo));
      const corte_isopor = cortePorUnidade(ficha, insumos, corte);
      const cmv_unitario = custo_insumos + p.mao_de_obra + corte_isopor;
      const margem = venda ? { unitaria: round(venda.preco_medio - cmv_unitario, 2), percentual: venda.preco_medio > 0 ? round(((venda.preco_medio - cmv_unitario) / venda.preco_medio) * 100, 1) : null } : null;
      return { ...p, ficha, custo_insumos, corte_isopor, cmv_unitario, venda, margem };
    });
  }

  private async validarFicha(ficha: any[]) {
    const ids = ficha.map((f) => f.insumo_id);
    if (ids.length !== new Set(ids).size) throw erro(400, 'Cada insumo pode aparecer só uma vez na ficha técnica');
    if (ids.length && (await this.db.insumo.count({ where: { id: { in: ids } } })) !== ids.length) {
      throw erro(400, 'Insumo da ficha técnica não encontrado');
    }
    const consumo = ids.length ? await this.db.insumo.findMany({ where: { id: { in: ids }, grupo: 'uso_consumo' }, select: { nome: true } }) : [];
    if (consumo.length) throw erro(400, `${consumo.map((i) => i.nome).join(', ')} é material de uso e consumo e não pode entrar na ficha técnica.`);
  }

  private async salvarFicha(tx: Tx, produtoId: string, ficha: any[]) {
    await tx.fichaTecnica.deleteMany({ where: { produto_id: produtoId } });
    if (ficha.length) {
      await tx.fichaTecnica.createMany({ data: ficha.map((f) => ({ produto_id: produtoId, insumo_id: f.insumo_id, quantidade: f.quantidade })) });
    }
  }

  async criarProduto(b: any) {
    await this.validarFicha(b.ficha);
    const doc = { id: novoId(), nome: b.nome.trim(), sku: (b.sku || '').trim(), mao_de_obra: b.mao_de_obra || 0 };
    await this.db.$transaction(async (tx) => {
      await tx.produto.create({ data: doc });
      await this.salvarFicha(tx, doc.id, b.ficha);
    });
    return doc;
  }

  async editarProduto(id: string, b: any) {
    await this.validarFicha(b.ficha);
    if (!(await this.db.produto.findUnique({ where: { id } }))) throw erro(404, 'Produto não encontrado');
    await this.db.$transaction(async (tx) => {
      await tx.produto.update({ where: { id }, data: { nome: b.nome.trim(), sku: (b.sku || '').trim(), mao_de_obra: b.mao_de_obra || 0 } });
      await this.salvarFicha(tx, id, b.ficha);
    });
    return { id };
  }

  async replicarFicha(origemId: string, destinos: string[], comMaoDeObra: boolean) {
    const origem = await this.db.produto.findUnique({ where: { id: origemId } });
    if (!origem) throw erro(404, 'Produto não encontrado');
    const alvo = [...new Set(destinos.filter((d) => d !== origemId))];
    if (!alvo.length) throw erro(400, 'Escolha ao menos um produto de destino');
    if ((await this.db.produto.count({ where: { id: { in: alvo } } })) !== alvo.length) throw erro(404, 'Produto de destino não encontrado');
    const ficha = await this.db.fichaTecnica.findMany({ where: { produto_id: origemId }, orderBy: { id: 'asc' } });
    await this.db.$transaction(async (tx) => {
      for (const pid of alvo) {
        await this.salvarFicha(tx, pid, ficha.map((f) => ({ insumo_id: f.insumo_id, quantidade: f.quantidade })));
        if (comMaoDeObra) await tx.produto.update({ where: { id: pid }, data: { mao_de_obra: origem.mao_de_obra } });
      }
    });
    return { ok: true, produtos: alvo.length, insumos: ficha.length };
  }

  // ---------- Notas (XML NF-e) ----------
  async verificarNotas(b: any) {
    const insumos = await this.mapaInsumos();
    const saida = [];
    for (const n of b.notas) {
      const dup = await this.db.notaCompra.findUnique({ where: { chave_acesso: n.chave_acesso } });
      const vinculos = n.codigos.length
        ? await this.db.mapaXml.findMany({ where: { cnpj_fornecedor: n.cnpj_fornecedor, codigo_produto_xml: { in: n.codigos } } })
        : [];
      const mapa: Record<string, any> = {};
      for (const v of vinculos) {
        if (insumos[v.insumo_id]) {
          mapa[v.codigo_produto_xml] = { insumo_id: v.insumo_id, fator_conversao: v.fator_conversao ?? 1, unidade_xml: v.unidade_xml || '' };
        }
      }
      saida.push({ chave_acesso: n.chave_acesso, duplicada: !!dup, mapa });
    }
    return saida;
  }

  async guardarXml(b: any) {
    // guarda o XML de uma nota já importada (antes de o app salvar os XMLs), sem sobrescrever
    if (!b.xml.includes(b.chave_acesso) || !(await this.db.notaCompra.findUnique({ where: { chave_acesso: b.chave_acesso } }))) {
      return { salvo: false };
    }
    if (await this.db.notaXml.findUnique({ where: { chave_acesso: b.chave_acesso } })) return { salvo: false };
    try {
      await this.db.notaXml.create({ data: { chave_acesso: b.chave_acesso, xml: b.xml } });
      return { salvo: true };
    } catch (e) {
      if (ehDuplicado(e)) return { salvo: false };
      throw e;
    }
  }

  async importarNota(b: any) {
    if (await this.db.notaCompra.findUnique({ where: { chave_acesso: b.chave_acesso } })) {
      throw erro(409, 'Esta nota já foi importada (chave de acesso duplicada)');
    }
    const insumos = await this.mapaInsumos();
    for (const it of b.itens) {
      if (!it.imobilizado && !it.novo_insumo && !insumos[it.insumo_id]) throw erro(400, `Selecione o insumo do item ${it.codigo_produto_xml}`);
    }
    const bens: any[] = [];
    const somaProd = soma(b.itens.map((it: any) => it.valor_produto));
    const ajuste = b.v_frete + b.v_seg + b.v_outro - b.v_desc;
    const nota = {
      id: novoId(), chave_acesso: b.chave_acesso, numero: b.numero, fornecedor: b.fornecedor, cnpj_fornecedor: b.cnpj_fornecedor,
      data_emissao: b.data_emissao, valor_total: b.valor_total, criado_em: agora(),
    };
    // 1) calcula tudo em memória
    const novos: any[] = [];
    const estados: Record<string, any> = {};
    const movs: any[] = [];
    const vinculos: Record<string, any> = {};
    for (let k = 0; k < b.itens.length; k++) {
      const it = b.itens[k];
      if (it.imobilizado) {
        const parteI = somaProd > 0 ? it.valor_produto / somaProd : 1 / b.itens.length;
        const custoI = it.valor_total_item !== null && it.valor_total_item !== undefined ? it.valor_total_item : Math.max(it.valor_produto + ajuste * parteI, 0);
        const oid = `nf|${b.chave_acesso}|${k}`;
        const qtdTxt = it.quantidade_xml > 1 ? ` (${String(it.quantidade_xml).replace('.', ',')} ${it.unidade_xml || 'un'})` : '';
        bens.push({
          id: novoId(), descricao: `${it.imobilizado.descricao}${qtdTxt}`.slice(0, 255), conta: it.imobilizado.conta, valor: Math.round(custoI * 100) / 100,
          data_aquisicao: b.data_emissao, vida_util_anos: it.imobilizado.vida_util_anos, valor_residual: 0, fornecedor: (b.fornecedor || '').slice(0, 255),
          nota_fiscal: (b.numero || '').slice(0, 60), origem: 'nf', origem_id: oid, origem_descricao: `NF-e ${b.numero} · ${it.descricao}`.slice(0, 255),
          nf_chave: b.chave_acesso, nf_origem_id: oid, contrapartida: 'fornecedor', editado: true, situacao: 'ativo', criado_em: agora(),
        });
        continue;
      }
      let base: any;
      if (it.novo_insumo) {
        base = {
          id: novoId(), nome: it.novo_insumo.nome.trim(), unidade: it.novo_insumo.unidade, estoque_atual: 0, custo_medio: 0,
          estoque_minimo: it.novo_insumo.estoque_minimo || 0, grupo: it.novo_insumo.grupo || 'producao',
        };
        novos.push(base);
      } else {
        base = insumos[it.insumo_id];
      }
      if (!estados[base.id]) {
        estados[base.id] = { antes: [base.estoque_atual, base.custo_medio], nome: base.nome, e: base.estoque_atual, c: base.custo_medio, novo: !!it.novo_insumo };
      }
      const st = estados[base.id];
      const parte = somaProd > 0 ? it.valor_produto / somaProd : 1 / b.itens.length;
      const custoItem = it.valor_total_item !== null && it.valor_total_item !== undefined
        ? it.valor_total_item : Math.max(it.valor_produto + ajuste * parte, 0);
      const qtd = it.quantidade_xml * it.fator_conversao;
      const custoUnit = custoItem / qtd;
      st.c = st.e > 0 ? (st.e * st.c + qtd * custoUnit) / (st.e + qtd) : custoUnit;
      st.e += qtd;
      movs.push(movDoc(b.data_emissao, 'entrada_nf', base.id, qtd, custoUnit, 'compra', { nota_id: nota.id, lote_id: nota.id }));
      vinculos[it.codigo_produto_xml] = { insumo_id: base.id, fator_conversao: it.fator_conversao, unidade_xml: it.unidade_xml || '' };
    }
    for (const d of novos) {
      d.estoque_atual = estados[d.id].e;
      d.custo_medio = estados[d.id].c;
    }
    // 2) grava tudo de uma vez (se algo falhar, nada é gravado)
    try {
      await this.db.$transaction(async (tx) => {
        await tx.notaCompra.create({ data: nota });
        if (novos.length) await tx.insumo.createMany({ data: novos });
        for (const [iid, st] of Object.entries<any>(estados)) {
          if (st.novo) continue;
          const r = await tx.insumo.updateMany({
            where: { id: iid, estoque_atual: st.antes[0], custo_medio: st.antes[1] },
            data: { estoque_atual: st.e, custo_medio: st.c },
          });
          if (r.count === 0) throw erro(409, `O estoque de ${st.nome} mudou durante a importação. Tente novamente.`);
        }
        if (movs.length) await tx.movimentacao.createMany({ data: movs });
        if (bens.length) {
          await (tx as any).ativoImobilizado.createMany({ data: bens });
          if (b.xml && b.xml.includes(b.chave_acesso)) {
            const conteudo = new Uint8Array(Buffer.from(b.xml, 'utf8'));
            await (tx as any).anexoImobilizado.createMany({ data: bens.map((x) => ({
              id: novoId(), ativo_id: x.id, tipo: 'nota', nome: `NF-e ${b.numero} - ${b.fornecedor}.xml`.replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 255),
              mime: 'application/xml', tamanho: conteudo.length, conteudo: conteudo as any, criado_em: agora(),
            })) });
          }
        }
        for (const [codigo, v] of Object.entries<any>(vinculos)) {
          await tx.mapaXml.upsert({
            where: { cnpj_fornecedor_codigo_produto_xml: { cnpj_fornecedor: b.cnpj_fornecedor, codigo_produto_xml: codigo } },
            create: { cnpj_fornecedor: b.cnpj_fornecedor, codigo_produto_xml: codigo, ...v },
            update: v,
          });
        }
        // pagamentos que estavam ligados a esta nota pela aba Fiscal passam a apontar para a nota do estoque
        const doc = await tx.docFiscal.findUnique({ where: { chave: b.chave_acesso } });
        if (doc) {
          const ligs = await tx.lancamentoDocFiscal.findMany({ where: { doc_id: doc.id } });
          for (const l of ligs) {
            await tx.lancamentoVinculo.create({ data: { lancamento_id: l.lancamento_id, nota_id: nota.id, valor: l.valor } });
          }
          if (ligs.length) await tx.lancamentoDocFiscal.deleteMany({ where: { doc_id: doc.id } });
        }
        if (b.xml && b.xml.includes(b.chave_acesso)) {
          await tx.notaXml.upsert({
            where: { chave_acesso: b.chave_acesso },
            create: { chave_acesso: b.chave_acesso, xml: b.xml },
            update: { xml: b.xml },
          });
        }
      }, { timeout: 60000 });
    } catch (e) {
      if (ehDuplicado(e)) throw erro(409, 'Esta nota já foi importada (chave de acesso duplicada)');
      throw e;
    }
    await recalcularPepsSeguro(this.db, movs.map((m) => m.insumo_id));
    return { nota_id: nota.id, itens: b.itens.length, imobilizados: bens.length };
  }

  // ---------- Baixa manual ----------
  async registrarBaixa(b: any) {
    const insumos = await this.mapaInsumos();
    let produtoId: string | null = null;
    let maoDeObra = 0;
    let corte = 0;
    const devolucao = b.motivo === 'devolucao_fornecedor';
    if (devolucao && b.alvo !== 'insumo') throw erro(400, 'Devolução ao fornecedor é feita por insumo');
    let necessidades: Record<string, number>;
    if (b.alvo === 'insumo') {
      if (!insumos[b.alvo_id]) throw erro(404, 'Insumo não encontrado');
      necessidades = { [b.alvo_id]: b.quantidade };
    } else {
      const produto = await this.db.produto.findUnique({ where: { id: b.alvo_id } });
      if (!produto) throw erro(404, 'Produto não encontrado');
      maoDeObra = produto.mao_de_obra || 0;
      const ficha = (await this.db.fichaTecnica.findMany({ where: { produto_id: b.alvo_id } })).filter((f) => insumos[f.insumo_id]);
      if (!ficha.length && maoDeObra <= 0) throw erro(400, 'Este produto não tem ficha técnica');
      necessidades = {};
      for (const f of ficha) necessidades[f.insumo_id] = f.quantidade * b.quantidade;
      corte = cortePorUnidade(ficha, insumos, await this.valorCorte());
      produtoId = b.alvo_id;
    }
    const faltas = Object.entries(necessidades)
      .filter(([i, q]) => q > insumos[i].estoque_atual + 1e-9)
      .map(([i, q]) => `${insumos[i].nome} (necessário ${fmt(q)} ${insumos[i].unidade}, disponível ${fmt(insumos[i].estoque_atual)} ${insumos[i].unidade})`);
    if (faltas.length) throw erro(400, 'Estoque insuficiente: ' + faltas.join('; '));

    const tipo = b.motivo === 'ajuste' ? 'ajuste' : 'baixa_manual';
    const lote = novoId();
    const extra = { produto_id: produtoId, quantidade_produto: produtoId ? b.quantidade : null, lote_id: lote };
    const movs: any[] = Object.entries(necessidades).map(([iid, q]) => movDoc(b.data, tipo, iid, -q, insumos[iid].custo_medio, b.motivo, extra));
    if (produtoId && maoDeObra > 0) movs.push({ ...movDoc(b.data, tipo, null, -b.quantidade, maoDeObra, b.motivo, extra), componente: 'mao_de_obra' });
    if (produtoId && corte > 0) movs.push({ ...movDoc(b.data, tipo, null, -b.quantidade, corte, b.motivo, extra), componente: 'corte_isopor' });
    let dev: any = null;
    if (devolucao) {
      const custo = round(soma(movs.map((m) => m.custo_total)), 2);
      dev = {
        id: novoId(), data: b.data, insumo_id: b.alvo_id, quantidade: b.quantidade, lote_id: lote,
        fornecedor: (b.fornecedor || '').trim(), nf_origem: (b.nf_origem || '').trim(), custo_baixa: custo,
        valor: round(b.valor_receber !== null && b.valor_receber !== undefined ? b.valor_receber : custo, 2),
        status: 'aguardando_extrato', lancamento_id: null, valor_recebido: null, criado_em: agora(),
      };
      for (const m of movs) m.devolucao_id = dev.id;
    }
    await this.db.$transaction(async (tx) => {
      for (const [iid, q] of Object.entries(necessidades)) {
        const r = await tx.insumo.updateMany({ where: { id: iid, estoque_atual: { gte: q - 1e-9 } }, data: { estoque_atual: { decrement: q } } });
        if (r.count === 0) throw erro(409, `O estoque de ${insumos[iid].nome} mudou durante a baixa. Confira e tente novamente.`);
      }
      await tx.movimentacao.createMany({ data: movs });
      if (dev) await tx.devolucaoReceber.create({ data: dev });
    });
    await recalcularPepsSeguro(this.db, Object.keys(necessidades));
    // custo da baixa já pelo PEPS
    const custo = (await this.db.movimentacao.aggregate({ where: { lote_id: lote }, _sum: { custo_total: true } }))._sum.custo_total || 0;
    return { custo_total: custo, insumos_baixados: Object.keys(necessidades).length, devolucao_id: dev ? dev.id : null, mov_id: movs[0]?.id ?? null };
  }

  async excluirBaixa(movId: string) {
    const mov = await this.db.movimentacao.findUnique({ where: { id: movId } });
    if (!mov || !['baixa_manual', 'ajuste'].includes(mov.tipo) || mov.nota_id || mov.quantidade >= 0) throw erro(404, 'Baixa não encontrada');
    const filtro = mov.lote_id ? { lote_id: mov.lote_id } : { id: movId };
    const movs = await this.db.movimentacao.findMany({ where: filtro });
    const devIds = [...new Set(movs.map((m) => m.devolucao_id).filter(Boolean))] as string[];
    const devs = devIds.length ? await this.db.devolucaoReceber.findMany({ where: { id: { in: devIds } } }) : [];
    if (devs.some((d) => d.status === 'conciliado' || d.lancamento_id)) {
      throw erro(400, 'Esta baixa tem uma devolução já conciliada com o extrato. Desvincule o lançamento no Financeiro antes de excluir.');
    }
    await this.db.$transaction(async (tx) => {
      const r = await tx.movimentacao.deleteMany({ where: { id: { in: movs.map((m) => m.id) } } });
      if (r.count !== movs.length) throw erro(409, 'Esta baixa já foi excluída ou está sendo excluída em outra aba.');
      for (const m of movs) {
        if (!m.insumo_id || m.quantidade >= 0) continue;
        const fator = m.fator_unidade ?? 1; // trocas de unidade feitas depois da baixa
        const q = -m.quantidade * fator;
        const c = m.custo_unitario / fator;
        const ins = await tx.insumo.findUnique({ where: { id: m.insumo_id } });
        if (!ins) continue;
        const e0 = ins.estoque_atual;
        const c0 = ins.custo_medio;
        const e1 = e0 + q;
        const base = Math.max(e0, 0);
        const c1 = (base * c0 + q * c) / (base + q);
        await tx.insumo.update({ where: { id: ins.id }, data: { estoque_atual: e1, custo_medio: c1 } });
      }
      if (devIds.length) {
        const d = await tx.devolucaoReceber.deleteMany({ where: { id: { in: devIds }, status: { not: 'conciliado' }, lancamento_id: null } });
        if (d.count !== devIds.length) throw erro(409, 'A devolução desta baixa foi conciliada agora há pouco. Nada foi excluído.');
      }
    });
    await recalcularPepsSeguro(this.db, movs.map((m) => m.insumo_id).filter(Boolean) as string[]);
    return { excluidas: movs.length };
  }

  // ---------- Dashboard e movimentações ----------
  async enriquecer(movs: any[]) {
    const insumos = await this.mapaInsumos();
    const produtos = Object.fromEntries((await this.db.produto.findMany({ select: { id: true, nome: true } })).map((p) => [p.id, p.nome]));
    const notaIds = [...new Set(movs.map((m) => m.nota_id).filter(Boolean))] as string[];
    const notas = Object.fromEntries((notaIds.length ? await this.db.notaCompra.findMany({ where: { id: { in: notaIds } } }) : []).map((n) => [n.id, n]));
    const nvIds = [...new Set(movs.map((m) => m.nota_venda_id).filter(Boolean))] as string[];
    const notasVenda = Object.fromEntries((nvIds.length ? await (this.db as any).notaVenda.findMany({ where: { id: { in: nvIds } }, select: { id: true, numero: true, cliente_nome: true } }) : []).map((n: any) => [n.id, n]));
    const devIds = [...new Set(movs.map((m) => m.devolucao_id).filter(Boolean))] as string[];
    const devs = Object.fromEntries((devIds.length ? await this.db.devolucaoReceber.findMany({ where: { id: { in: devIds } } }) : []).map((d) => [d.id, d]));
    const nomes: Record<string, string> = { mao_de_obra: 'Mão de obra – montagem', corte_isopor: 'Corte do isopor' };
    return movs.map((m) => {
      const d = devs[m.devolucao_id];
      const ins = insumos[m.insumo_id] || {};
      const comp = m.componente;
      const n = notas[m.nota_id];
      return {
        ...m,
        devolucao: d ? { status: d.status, fornecedor: d.fornecedor, nf_origem: d.nf_origem, valor: d.valor } : null,
        insumo_nome: comp && nomes[comp] ? nomes[comp] : ins.nome || '(removido)',
        unidade: comp && nomes[comp] ? 'un' : m.unidade_original || ins.unidade || '',
        produto_nome: m.produto_id ? produtos[m.produto_id] ?? null : null,
        nota_numero: n ? n.numero : notasVenda[m.nota_venda_id]?.numero ?? null,
        fornecedor: n ? n.fornecedor : notasVenda[m.nota_venda_id]?.cliente_nome ?? null,
      };
    });
  }

  private filtroPeriodo(inicio?: string, fim?: string): any {
    if (!inicio && !fim) return {};
    const data: any = {};
    if (inicio) data.gte = inicio;
    if (fim) data.lte = fim;
    return { data };
  }

  private async somaCusto(where: any): Promise<number> {
    const r = await this.db.movimentacao.aggregate({ where, _sum: { custo_total: true } });
    return r._sum.custo_total || 0;
  }

  private async idsConsumo(): Promise<string[]> {
    return (await this.db.insumo.findMany({ where: { grupo: 'uso_consumo' }, select: { id: true } })).map((i) => i.id);
  }

  /** CMV (vendas de produtos), perdas de produção e consumo de material de uso e consumo (despesa). */
  async cmvEPerdas(inicio?: string, fim?: string): Promise<[number, number, number]> {
    const f = this.filtroPeriodo(inicio, fim);
    const consumo = await this.idsConsumo();
    const foraConsumo = consumo.length ? { OR: [{ insumo_id: null }, { insumo_id: { notIn: consumo } }] } : {};
    return [
      (await this.somaCusto({ ...f, motivo: 'venda', produto_id: { not: null } })) - (await this.somaCusto({ ...f, motivo: 'devolucao_venda' })),
      await this.somaCusto({ ...f, motivo: 'perda', ...foraConsumo }),
      consumo.length
        ? await this.somaCusto({ ...f, tipo: 'baixa_manual', insumo_id: { in: consumo }, motivo: { notIn: ['devolucao_fornecedor', 'ajuste'] } })
        : 0,
    ];
  }

  async resumo(inicio?: string, fim?: string) {
    const [cmv, perdas, consumo] = await this.cmvEPerdas(inicio, fim);
    return { cmv, perdas, consumo };
  }

  async dashboard() {
    const insumos = await this.db.insumo.findMany({ orderBy: { nome: 'asc' } });
    const mes = hoje().slice(0, 7);
    const [cmv, perdas, consumo] = await this.cmvEPerdas(`${mes}-01`, `${mes}-31`);
    const alertas = insumos.filter((i) => i.estoque_atual < i.estoque_minimo);
    const valor = (g: string) => soma(insumos.filter((i) => (i.grupo || 'producao') === g).map((i) => i.estoque_atual * i.custo_medio));
    const ultimas = await this.db.movimentacao.findMany({ orderBy: { criado_em: 'desc' }, take: 10 });
    return {
      valor_estoque: valor('producao'),
      valor_estoque_consumo: valor('uso_consumo'),
      consumo_mes: consumo,
      abaixo_minimo: alertas.length,
      cmv_mes: cmv,
      perdas_mes: perdas,
      mes,
      alertas,
      ultimas: await this.enriquecer(ultimas),
    };
  }

  async listarMovimentacoes(q: { inicio?: string; fim?: string; tipo?: string; insumo_id?: string; limit?: number }) {
    const where: any = this.filtroPeriodo(q.inicio, q.fim);
    if (q.tipo) where.tipo = q.tipo;
    if (q.insumo_id) where.insumo_id = q.insumo_id;
    const limit = Math.min(Math.max(Number(q.limit) || 5000, 1), 20000);
    const movs = await this.db.movimentacao.findMany({ where, orderBy: [{ data: 'desc' }, { criado_em: 'desc' }], take: limit });
    return this.enriquecer(movs);
  }
}
