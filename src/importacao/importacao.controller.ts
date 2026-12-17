import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import JSZip from 'jszip';
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { PrismaService } from '../prisma.service';
import { agora, erro } from '../common/util';
import { chaveExata, normalizar } from '../financeiro/texto';

const semAcento = (t: string) => (t || '').normalize('NFKD').replace(/[^\x00-\x7F]/g, '');
const n = (v: any, d = 0) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));
const nOpt = (v: any) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v));
const s = (v: any, d = '') => (v === null || v === undefined ? d : String(v));
const sOpt = (v: any) => (v === null || v === undefined || v === '' ? null : String(v));
const lista = (v: any) => (Array.isArray(v) ? v : []);

/**
 * Importa os dados do sistema antigo (Emergent), lidos pelas próprias telas dele.
 * Só funciona com o banco vazio, para não duplicar nada.
 */
@Controller('api/importacao')
export class ImportacaoController {
  constructor(private readonly db: PrismaService) {}

  private async contagens() {
    const [insumos, produtos, movimentacoes, notas, contas, lancamentos, cartoes, contasPagar] = await Promise.all([
      this.db.insumo.count(), this.db.produto.count(), this.db.movimentacao.count(), this.db.notaCompra.count(),
      this.db.contaBancaria.count(), this.db.lancamento.count(), this.db.cartao.count(), this.db.contaPagar.count(),
    ]);
    return { insumos, produtos, movimentacoes, notas, contas, lancamentos, cartoes, contas_pagar: contasPagar };
  }

  @Get('status')
  async status() {
    const c = await this.contagens();
    return { vazio: Object.values(c).every((x) => x === 0), contagens: c };
  }

  /** Lê o arquivo importacao/backup-gestao-vasos.json (na pasta do sistema) e importa. */
  @Post('antigo-arquivo')
  async importarArquivo(@Query('forcar') forcar?: string) {
    const arq = join(process.cwd(), '..', 'importacao', 'backup-gestao-vasos.json');
    if (!existsSync(arq)) throw erro(404, 'Arquivo importacao/backup-gestao-vasos.json não encontrado');
    return this.importar(JSON.parse(readFileSync(arq, 'utf-8')), forcar);
  }

  @Post('antigo')
  async importar(@Body() body: any, @Query('forcar') forcar?: string) {
    const c = body?.colecoes || {};
    const antes = await this.contagens();
    if (!Object.values(antes).every((x) => x === 0) && forcar !== 'sim') {
      throw erro(409, 'O sistema novo já tem dados. A importação só pode ser feita com ele vazio, para não duplicar informações.');
    }

    // ---------- estoque ----------
    const insumos = lista(c.insumos).map((i) => ({
      id: s(i.id), nome: s(i.nome), unidade: s(i.unidade, 'un'), estoque_atual: n(i.estoque_atual), custo_medio: n(i.custo_medio),
      estoque_minimo: n(i.estoque_minimo), embalagem_nome: s(i.embalagem_nome), embalagem_qtd: nOpt(i.embalagem_qtd),
      unidade_consumo_nome: s(i.unidade_consumo_nome), corte_isopor: !!i.corte_isopor,
    }));
    const produtos = lista(c.produtos).map((p) => ({ id: s(p.id), nome: s(p.nome), sku: s(p.sku), mao_de_obra: n(p.mao_de_obra) }));
    const fichas = lista(c.produtos).flatMap((p) => lista(p.ficha).map((f) => ({ produto_id: s(p.id), insumo_id: s(f.insumo_id), quantidade: n(f.quantidade) })));
    const notas = lista(c.notas).map((x) => ({
      id: s(x.id), chave_acesso: s(x.chave_acesso), numero: s(x.numero), fornecedor: s(x.fornecedor), cnpj_fornecedor: s(x.cnpj_fornecedor),
      data_emissao: s(x.data_emissao), valor_total: n(x.valor_total), criado_em: s(x.criado_em, agora()),
    }));
    const movs = lista(c.movimentacoes).map((m) => ({
      id: s(m.id), data: s(m.data), tipo: s(m.tipo), insumo_id: sOpt(m.insumo_id), produto_id: sOpt(m.produto_id), quantidade: n(m.quantidade),
      custo_unitario: n(m.custo_unitario), custo_total: n(m.custo_total), motivo: s(m.motivo), nota_id: sOpt(m.nota_id),
      quantidade_produto: nOpt(m.quantidade_produto), lote_id: sOpt(m.lote_id), componente: sOpt(m.componente), devolucao_id: sOpt(m.devolucao_id),
      unidade_original: sOpt(m.unidade_original), fator_unidade: nOpt(m.fator_unidade), criado_em: s(m.criado_em, agora()),
    }));

    // ---------- financeiro ----------
    const contas = lista(c.contas).map((x) => ({ id: s(x.id), nome: s(x.nome), banco: s(x.banco), saldo_inicial: n(x.saldo_inicial), tipo: s(x.tipo, 'corrente') }));
    const categorias = lista(c.categorias).map((x) => ({ id: s(x.id), nome: s(x.nome), sistema: sOpt(x.sistema) }));
    const lancsOrig = lista(c.lancamentos).sort((a, b) => (s(a.criado_em) < s(b.criado_em) ? -1 : 1));
    const vistos: Record<string, number> = {};
    const lancamentos = lancsOrig.map((l) => {
      const t = l.transferencia;
      let hash: string;
      if (l.manual) hash = `manual|${l.id}`;
      else if (t && t.espelho && !l.importacao_id) hash = `transf|${t.par_id}`;
      else {
        const desc = semAcento(s(l.descricao)).toLowerCase().replace(/\s+/g, ' ').trim();
        const base = `${l.data}|${Math.round(n(l.valor) * 100)}|${desc}`;
        const k = `${l.conta_id}|${base}`;
        vistos[k] = (vistos[k] || 0) + 1;
        hash = createHash('sha256').update(`${base}|${vistos[k]}`).digest('hex');
      }
      return {
        id: s(l.id), conta_id: s(l.conta_id), data: s(l.data), descricao: s(l.descricao), documento: s(l.documento), valor: n(l.valor), hash,
        chave: l.chave ?? normalizar(s(l.descricao)), chave_exata: s(l.chave_exata || chaveExata(s(l.descricao))).slice(0, 500),
        categoria_id: sOpt(l.categoria_id), categoria_auto: !!l.categoria_auto, observacao: s(l.observacao), importacao_id: sOpt(l.importacao_id),
        importacao_mesclada: sOpt(l.importacao_mesclada), manual: !!l.manual, mesclado_manual: !!l.mesclado_manual,
        transf_par_id: t ? sOpt(t.par_id) : null, transf_conta_id: t ? sOpt(t.conta_id) : null, transf_espelho: !!(t && t.espelho),
        criado_em: s(l.criado_em, agora()),
      };
    });
    const vinculos = lancsOrig.flatMap((l) => lista(l.vinculos).map((v) => ({ lancamento_id: s(l.id), nota_id: s(v.nota_id), valor: n(v.valor) })));
    const fretes = lancsOrig.filter((l) => l.frete).map((l) => ({
      id: s(l.frete.id), lancamento_id: s(l.id), criterio: s(l.frete.criterio, 'valor'), criado_em: s(l.frete.criado_em, agora()),
      notas: lista(l.frete.notas), itens: lista(l.frete.itens),
    }));
    const devolucoes = lista(c.devolucoes).map((d) => ({
      id: s(d.id), data: s(d.data), insumo_id: s(d.insumo_id), quantidade: n(d.quantidade), lote_id: s(d.lote_id), fornecedor: s(d.fornecedor),
      nf_origem: s(d.nf_origem), custo_baixa: n(d.custo_baixa), valor: n(d.valor), status: s(d.status, 'aguardando_extrato'),
      lancamento_id: sOpt(d.lancamento_id), valor_recebido: nOpt(d.valor_recebido), criado_em: s(d.criado_em, agora()), conciliado_em: sOpt(d.conciliado_em),
    }));

    // ---------- cartões ----------
    const cartoes = lista(c.cartoes).map((x) => ({
      id: s(x.id), nome: s(x.nome), banco: s(x.banco), tipo: s(x.tipo, 'PJ'), dia_fechamento: n(x.dia_fechamento, 1), dia_vencimento: n(x.dia_vencimento, 1),
    }));
    const compras = lista(c.compras_cartao).map((x) => ({
      id: s(x.id), cartao_id: s(x.cartao_id), descricao: s(x.descricao), valor_total: n(x.valor_total), parcelas: n(x.parcelas, 1),
      data_compra: s(x.data_compra), primeira_fatura: s(x.primeira_fatura), criado_em: s(x.criado_em, agora()),
    }));
    const faturas = lista(c.faturas_cartao);
    const parcelas = faturas.flatMap((f) => lista(f.parcelas)).map((p) => ({
      id: s(p.id), cartao_id: s(p.cartao_id), compra_id: s(p.compra_id), descricao: s(p.descricao), numero: n(p.numero, 1),
      total_parcelas: n(p.total_parcelas, 1), valor: n(p.valor), competencia: s(p.competencia), vencimento: s(p.vencimento),
      data_compra: s(p.data_compra), paga: !!p.paga, data_pagamento: sOpt(p.data_pagamento),
    }));
    const vincFatura = faturas.filter((f) => f.vinculo?.lancamento?.id).map((f) => ({
      cartao_id: s(f.cartao_id ?? f.parcelas?.[0]?.cartao_id), competencia: s(f.competencia), lancamento_id: s(f.vinculo.lancamento.id), vinculado_em: agora(),
    }));

    // ---------- contas a pagar ----------
    const cpTodas = lista(c.contas_pagar);
    const pagFatura = cpTodas.filter((x) => x.origem === 'fatura' && x.status === 'paga').map((x) => ({
      cartao_id: s(x.cartao_id), competencia: s(x.competencia), valor_pago: n(x.valor_pago), conta_id: sOpt(x.conta_bancaria_id),
    }));
    const contasPagar = cpTodas.filter((x) => x.origem !== 'fatura').map((x) => ({
      id: s(x.id), descricao: s(x.descricao), fornecedor: s(x.fornecedor), categoria_id: sOpt(x.categoria_id), valor: n(x.valor),
      valor_estimado: !!x.valor_estimado, vencimento: s(x.vencimento), observacao: s(x.observacao), recorrencia_id: sOpt(x.recorrencia_id),
      competencia: sOpt(x.competencia), grupo_id: sOpt(x.grupo_id), parcela: nOpt(x.parcela), total_parcelas: nOpt(x.total_parcelas),
      status: s(x.status, 'aberta'), data_pagamento: sOpt(x.data_pagamento), valor_pago: nOpt(x.valor_pago), conta_bancaria_id: sOpt(x.conta_bancaria_id),
      lancamento_id: sOpt(x.lancamento_id), tem_categoria_anterior: 'categoria_anterior' in x, categoria_anterior: sOpt(x.categoria_anterior),
      categoria_aplicada: sOpt(x.categoria_aplicada), criado_em: s(x.criado_em, agora()),
    }));
    const recorrencias = lista(c.recorrencias).map((r) => ({
      id: s(r.id), descricao: s(r.descricao), fornecedor: s(r.fornecedor), categoria_id: sOpt(r.categoria_id), valor: n(r.valor), observacao: s(r.observacao),
      periodicidade: s(r.periodicidade, 'mensal'), dia: n(r.dia, 1), tipo_valor: s(r.tipo_valor, 'fixo'), inicio: s(r.inicio), termino: sOpt(r.termino),
      ajuste: s(r.ajuste, 'manter'), status: s(r.status, 'ativa'), excluidas: lista(r.excluidas), retomada_em: sOpt(r.retomada_em), criado_em: s(r.criado_em, agora()),
    }));

    // ---------- XMLs das notas (vêm dentro do ZIP do relatório) ----------
    const xmls: { chave_acesso: string; xml: string }[] = [];
    if (body?.relatorio_zip_base64) {
      const zip = await JSZip.loadAsync(Buffer.from(body.relatorio_zip_base64, 'base64'));
      for (const nome of Object.keys(zip.files)) {
        const m = nome.match(/NFe([0-9A-Za-z]+)\.xml$/);
        if (m) xmls.push({ chave_acesso: m[1], xml: await zip.files[nome].async('string') });
      }
    }

    const lote = async (fn: (d: any[]) => Promise<any>, dados: any[], tam = 500) => {
      for (let i = 0; i < dados.length; i += tam) await fn(dados.slice(i, i + tam));
    };
    const config = body?.corte_isopor !== undefined && body?.corte_isopor !== null ? n(body.corte_isopor, 10) : null;

    await this.db.$transaction(async (tx) => {
      if (forcar === 'sim') {
        for (const t of ['lancamento_vinculos', 'lancamentos', 'frete_vinculos', 'devolucoes_receber', 'regras_exatas', 'categorias', 'contas_bancarias',
          'parcelas_cartao', 'compras_cartao', 'vinculos_fatura', 'pagamentos_fatura', 'cartoes', 'contas_pagar', 'recorrencias_pagar',
          'movimentacoes', 'ficha_tecnica', 'produtos', 'mapa_xml', 'notas_xml', 'notas_compra', 'insumos', 'config']) {
          await tx.$executeRawUnsafe(`DELETE FROM \`${t}\``);
        }
      }
      await lote((d) => tx.insumo.createMany({ data: d, skipDuplicates: true }), insumos);
      await lote((d) => tx.produto.createMany({ data: d, skipDuplicates: true }), produtos);
      await lote((d) => tx.fichaTecnica.createMany({ data: d }), fichas);
      await lote((d) => tx.notaCompra.createMany({ data: d, skipDuplicates: true }), notas);
      await lote((d) => tx.notaXml.createMany({ data: d, skipDuplicates: true }), xmls, 50);
      await lote((d) => tx.movimentacao.createMany({ data: d, skipDuplicates: true }), movs);
      if (config !== null) await tx.config.upsert({ where: { id: 'corte_isopor' }, create: { id: 'corte_isopor', valor: config }, update: { valor: config } });
      await lote((d) => tx.contaBancaria.createMany({ data: d, skipDuplicates: true }), contas);
      await lote((d) => tx.categoria.createMany({ data: d, skipDuplicates: true }), categorias);
      await lote((d) => tx.lancamento.createMany({ data: d, skipDuplicates: true }), lancamentos);
      await lote((d) => tx.lancamentoVinculo.createMany({ data: d }), vinculos);
      await lote((d) => tx.freteVinculo.createMany({ data: d, skipDuplicates: true }), fretes);
      await lote((d) => tx.devolucaoReceber.createMany({ data: d, skipDuplicates: true }), devolucoes);
      await lote((d) => tx.cartao.createMany({ data: d, skipDuplicates: true }), cartoes);
      await lote((d) => tx.compraCartao.createMany({ data: d, skipDuplicates: true }), compras);
      await lote((d) => tx.parcelaCartao.createMany({ data: d, skipDuplicates: true }), parcelas);
      await lote((d) => tx.vinculoFatura.createMany({ data: d, skipDuplicates: true }), vincFatura);
      await lote((d) => tx.pagamentoFatura.createMany({ data: d, skipDuplicates: true }), pagFatura);
      await lote((d) => tx.recorrenciaPagar.createMany({ data: d, skipDuplicates: true }), recorrencias);
      await lote((d) => tx.contaPagar.createMany({ data: d, skipDuplicates: true }), contasPagar);
    }, { timeout: 600000, maxWait: 20000 });

    return {
      ok: true,
      importados: {
        insumos: insumos.length, produtos: produtos.length, fichas: fichas.length, notas: notas.length, xmls: xmls.length, movimentacoes: movs.length,
        contas: contas.length, categorias: categorias.length, lancamentos: lancamentos.length, vinculos_notas: vinculos.length, fretes: fretes.length,
        devolucoes: devolucoes.length, cartoes: cartoes.length, compras_cartao: compras.length, parcelas_cartao: parcelas.length,
        contas_pagar: contasPagar.length, recorrencias: recorrencias.length,
      },
      depois: await this.contagens(),
    };
  }
}
