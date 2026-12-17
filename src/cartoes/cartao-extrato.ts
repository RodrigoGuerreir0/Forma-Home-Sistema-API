import { Body, Controller, Delete, Get, Param, Post, Put, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { planilhaNotas, lerNfe, classificacaoDosItens, NotaEntrada } from '../fiscal/planilha-notas';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { agora, competencia, diaNoMes, erro, novoId, parseData, round, soma, somarMeses, TOL, validar, zData, zn } from '../common/util';
import { hashes, normalizar } from '../financeiro/texto';
import { TIPOS_ANEXO, NOMES_TIPO } from '../common/anexos';
import { ANALITICAS } from '../contabil/plano';
import { MotorContabil } from '../contabil/motor';

const LinhaIn = z.object({ data: zData, descricao: z.string().trim().min(1).max(500), documento: z.string().max(255).optional().default(''), valor: zn(z.number()) });
const ImportarIn = z.object({
  arquivo: z.string().max(255).optional().default(''),
  formato: z.string().max(10).optional().default(''),
  fatura: z.string().regex(/^\d{4}-\d{2}$/).nullable().optional(), // null = automática pela data de fechamento
  linhas: z.array(LinhaIn).min(1).max(5000),
});
const VerificarIn = z.object({ linhas: z.array(LinhaIn).max(5000) });
const EditarIn = z.object({
  categoria_id: z.string().nullable().optional(),
  observacao: z.string().max(500).optional(),
  pagamento: z.boolean().optional(),
  fatura: z.string().regex(/^\d{4}-\d{2}$/).optional(),
});
const AnexoIn = z.object({ tipo: z.enum(TIPOS_ANEXO).default('comprovante'), nome: z.string().trim().min(1).max(255), base64: z.string().min(1) });
const DocsIn = z.object({ doc_ids: z.array(z.string()).max(50) });

const RE_PAGAMENTO = /\b(pagamento|pagto|pgto|pag fatura|pagamento recebido|pagamento efetuado|pagamento de fatura|credito de pagamento)\b/;
const MAX_ANEXO = 20 * 1024 * 1024;

/** Mês da fatura (mês do vencimento) em que cai uma compra feita nessa data. */
export function faturaDaData(cartao: { dia_fechamento: number; dia_vencimento: number }, data: string): string {
  const d = parseData(data);
  const ano = d.getUTCFullYear();
  const mes = d.getUTCMonth() + 1;
  const [fa, fm] = d <= diaNoMes(ano, mes, cartao.dia_fechamento) ? [ano, mes] : somarMeses(ano, mes, 1);
  const [va, vm] = cartao.dia_vencimento > cartao.dia_fechamento ? [fa, fm] : somarMeses(fa, fm, 1);
  return competencia(va, vm);
}

/** Confere o arquivo anexado: PDF, XML ou imagem (JPG/PNG), até 20 MB. */
export function lerAnexo(base64: string, nome: string) {
  const buf = Buffer.from(base64.replace(/^data:[^,]*,/, ''), 'base64');
  if (buf.length > MAX_ANEXO) throw erro(400, 'Arquivo grande demais (máximo 20 MB).');
  const ini = buf.subarray(0, 8);
  let mime = '';
  if (ini.subarray(0, 5).toString('latin1') === '%PDF-') mime = 'application/pdf';
  else if (ini[0] === 0xff && ini[1] === 0xd8) mime = 'image/jpeg';
  else if (ini.subarray(1, 4).toString('latin1') === 'PNG') mime = 'image/png';
  else if (/^\s*<(\?xml|nfeProc|NFe|CompNfse|Nfse|ConsultarNfse)/i.test(buf.subarray(0, 200).toString('utf8').replace(/^﻿/, ''))) mime = 'application/xml';
  if (!mime) throw erro(400, 'Envie um PDF, XML (nota fiscal) ou imagem JPG/PNG.');
  return { conteudo: new Uint8Array(buf), mime, nome };
}

const limpo = (t: string) => String(t || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
const valorTxt = (v: number) => `R$ ${Math.abs(v).toFixed(2).replace('.', ',')}`;
const br = (iso?: string) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');
const disp = (nome: string) => `attachment; filename="${nome.normalize('NFKD').replace(/[^\x20-\x7E]/g, '').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(nome)}`;
const mesBR = (c: string) => (c ? `${c.slice(5, 7)}/${c.slice(0, 4)}` : '');

@Controller('api/fin/cartoes')
export class CartaoExtratoController {
  constructor(private readonly prisma: PrismaService) {}
  private get db(): any { return this.prisma as any; }

  private async cartao(id: string) {
    const c = await this.db.cartao.findUnique({ where: { id } });
    if (!c) throw erro(404, 'Cartão não encontrado');
    return c;
  }

  private filtro(id: string, q: any) {
    const f: any = { cartao_id: id };
    if (q.fatura) f.fatura = q.fatura;
    if (q.inicio || q.fim) f.data = { ...(q.inicio ? { gte: q.inicio } : {}), ...(q.fim ? { lte: q.fim } : {}) };
    return f;
  }

  /** Linhas do extrato do cartão, com categoria, anexos e notas ligadas. */
  private async linhas(id: string, q: any) {
    const itens: any[] = await this.db.cartaoLancamento.findMany({ where: this.filtro(id, q), orderBy: [{ data: 'asc' }, { fatura: 'asc' }, { criado_em: 'asc' }, { id: 'asc' }] });
    const ids = itens.map((i) => i.id);
    const cats = Object.fromEntries((await this.db.categoria.findMany()).map((c: any) => [c.id, c.nome]));
    const anexos: Record<string, number> = {};
    if (ids.length) for (const g of await this.db.anexoCartao.groupBy({ by: ['cartao_lanc_id'], _count: { _all: true }, where: { cartao_lanc_id: { in: ids } } })) anexos[g.cartao_lanc_id] = g._count._all;
    const ligs: any[] = ids.length ? await this.db.cartaoLancDocFiscal.findMany({ where: { cartao_lanc_id: { in: ids } } }) : [];
    const docs = Object.fromEntries((ligs.length ? await this.db.docFiscal.findMany({ where: { id: { in: ligs.map((l) => l.doc_id) } }, select: { id: true, tipo: true, numero: true, emitente_nome: true, chave: true, valor: true } }) : []).map((d: any) => [d.id, d]));
    const porLanc: Record<string, any[]> = {};
    for (const l of ligs) if (docs[l.doc_id]) (porLanc[l.cartao_lanc_id] ||= []).push({ ...docs[l.doc_id], valor_ligado: l.valor });
    return itens.map((i) => ({ ...i, categoria_nome: i.categoria_id ? cats[i.categoria_id] || '' : '', anexos_qtd: anexos[i.id] || 0, docs_fiscais: porLanc[i.id] || [] }));
  }

  // ---------- lançamentos manuais antigos (tela de compras) viram linhas do extrato, uma vez só ----------
  private static migrado = false;
  private async migrarManuaisAntigos() {
    if (CartaoExtratoController.migrado) return;
    const cfg = await this.db.config.findUnique({ where: { id: 'cartao_manuais_migrados' } });
    if (!cfg) {
      const compras = Object.fromEntries((await this.db.compraCartao.findMany()).map((c: any) => [c.id, c]));
      const parcelas: any[] = await this.db.parcelaCartao.findMany();
      const docs = parcelas.map((p) => ({
        id: novoId(), cartao_id: p.cartao_id, data: p.data_compra,
        descricao: p.total_parcelas > 1 ? `${p.descricao} - Parcela ${p.numero}/${p.total_parcelas}` : p.descricao,
        documento: '', valor: -round(p.valor, 2), hash: `manual|${p.id}`, chave_exata: normalizar(p.descricao).slice(0, 500), fatura: p.competencia,
        pagamento: false, categoria_id: null, categoria_auto: false, observacao: '', importacao_id: null, manual: true, compra_id: p.compra_id,
        criado_em: compras[p.compra_id]?.criado_em || agora(),
      }));
      for (let i = 0; i < docs.length; i += 500) await this.db.cartaoLancamento.createMany({ data: docs.slice(i, i + 500), skipDuplicates: true });
      await this.db.config.create({ data: { id: 'cartao_manuais_migrados', valor: docs.length, dados: { em: agora() } } });
    }
    CartaoExtratoController.migrado = true;
  }

  /** Lançamentos manuais do cartão que ainda não se juntaram a uma linha importada. */
  private async manuaisLivres(cartaoId: string) {
    const ms: any[] = await this.db.cartaoLancamento.findMany({ where: { cartao_id: cartaoId, manual: true } });
    const porCompra: Record<string, number> = {};
    for (const m of ms) if (m.compra_id) porCompra[m.compra_id] = (porCompra[m.compra_id] || 0) + 1;
    return ms.map((m) => ({ ...m, parcelado: !!m.compra_id && porCompra[m.compra_id] > 1 }));
  }

  /** Acha o lançamento manual que corresponde a uma linha do arquivo: mesmo valor e mesma fatura (ou data até 5 dias, se não for parcelado). */
  private acharManual(manuais: any[], usados: Set<string>, l: { data: string; valor: number }, fatura: string) {
    const dias = (a: string, b: string) => Math.abs(parseData(a).getTime() - parseData(b).getTime()) / 864e5;
    const c = manuais.filter((m) => !usados.has(m.id) && Math.abs(m.valor - l.valor) < 0.01 && (m.fatura === fatura || (!m.parcelado && dias(m.data, l.data) <= 5)));
    c.sort((a, b) => Number(b.fatura === fatura) - Number(a.fatura === fatura) || dias(a.data, l.data) - dias(b.data, l.data));
    return c[0] || null;
  }

  @Get(':id/extrato')
  async extrato(@Param('id') id: string, @Query() q: any) {
    await this.cartao(id);
    await this.migrarManuaisAntigos();
    const itens = await this.linhas(id, q);
    const faturas = (await this.db.cartaoLancamento.groupBy({ by: ['fatura'], where: { cartao_id: id } })).map((g: any) => g.fatura).filter(Boolean).sort();
    const compras = itens.filter((i) => !i.pagamento && i.valor < 0);
    const creditos = itens.filter((i) => !i.pagamento && i.valor > 0);
    const pags = itens.filter((i) => i.pagamento);
    return {
      itens, faturas,
      resumo: {
        compras: round(-soma(compras.map((i) => i.valor)), 2), creditos: round(soma(creditos.map((i) => i.valor)), 2),
        pagamentos: round(soma(pags.map((i) => i.valor)), 2), total_fatura: round(-soma(itens.filter((i) => !i.pagamento).map((i) => i.valor)), 2),
        sem_categoria: compras.concat(creditos).filter((i) => !i.categoria_id).length,
        sem_comprovante: compras.filter((i) => !i.anexos_qtd && !i.docs_fiscais.length).length,
        manuais: itens.filter((i) => i.manual).length,
      },
    };
  }

  @Post(':id/extrato/verificar')
  async verificar(@Param('id') id: string, @Body() b: any) {
    const v = validar(VerificarIn.extend({ fatura: z.string().regex(/^\d{4}-\d{2}$/).nullable().optional() }), b);
    const cartao = await this.cartao(id);
    await this.migrarManuaisAntigos();
    const linhas: any[] = v.linhas.map((l: any) => ({ ...l, valor: round(l.valor, 2) }));
    const hs = hashes(linhas);
    const existentes = new Set<string>();
    for (let i = 0; i < hs.length; i += 500) {
      for (const x of await this.db.cartaoLancamento.findMany({ where: { cartao_id: id, hash: { in: hs.slice(i, i + 500) } }, select: { hash: true } })) existentes.add(x.hash);
    }
    const manuais = await this.manuaisLivres(id);
    const usados = new Set<string>();
    const juntar: Record<number, string> = {};
    linhas.forEach((l, i) => {
      if (existentes.has(hs[i])) return;
      const m = this.acharManual(manuais, usados, l, v.fatura || faturaDaData(cartao, l.data));
      if (m) { usados.add(m.id); juntar[i] = m.descricao; }
    });
    return { duplicados: hs.map((h, i) => (existentes.has(h) ? i : -1)).filter((i) => i >= 0), manuais: juntar };
  }

  /**
   * Grava linhas no cartão: ignora as que já existem; se houver lançamento manual igual (valor + fatura),
   * junta com ele (mantém categoria, comprovantes e notas) em vez de duplicar.
   * `origemId` = linha existente (de outro cartão) que deve ser reaproveitada em vez de criar uma nova.
   */
  private async gravarLinhas(cartao: any, entradas: { l: any; hash: string; fatura: string; categoria_id?: string | null; observacao?: string; origemId?: string }[], imp: string) {
    const anteriores: any[] = await this.db.cartaoLancamento.findMany({ where: { categoria_id: { not: null } }, select: { chave_exata: true, valor: true, categoria_id: true }, orderBy: { criado_em: 'asc' } });
    const lembrar = new Map<string, string>(anteriores.map((a) => [`${a.valor < 0 ? 'c' : 'e'}|${a.chave_exata}`, a.categoria_id]));
    const existentes = new Set((await this.db.cartaoLancamento.findMany({ where: { cartao_id: cartao.id, hash: { in: entradas.map((e) => e.hash) } }, select: { hash: true } })).map((x: any) => x.hash));
    const manuais = await this.manuaisLivres(cartao.id);
    const usados = new Set<string>();
    const criado = agora();
    let inseridos = 0, juntados = 0, duplicados = 0, categorizados = 0;
    for (const e of entradas) {
      const l = e.l;
      if (existentes.has(e.hash)) {
        duplicados++;
        if (e.origemId) await this.apagarLinhas([e.origemId]);
        continue;
      }
      existentes.add(e.hash);
      const chave = normalizar(l.descricao).slice(0, 500);
      const pagamento = l.valor > 0 && RE_PAGAMENTO.test(chave);
      const lembrada = pagamento ? null : lembrar.get(`${l.valor < 0 ? 'c' : 'e'}|${chave}`) || null;
      const m = pagamento ? null : this.acharManual(manuais, usados, l, e.fatura);
      if (m) {
        usados.add(m.id);
        const cat = m.categoria_id || e.categoria_id || lembrada;
        await this.db.cartaoLancamento.update({
          where: { id: m.id },
          data: {
            data: l.data, descricao: l.descricao.trim(), documento: (l.documento || '').trim().slice(0, 255), hash: e.hash, chave_exata: chave, fatura: e.fatura,
            importacao_id: imp, manual: false, categoria_id: cat, categoria_auto: !m.categoria_id && !e.categoria_id && !!lembrada,
            observacao: m.observacao || e.observacao || '',
            manual_original: { data: m.data, descricao: m.descricao, documento: m.documento, hash: m.hash, chave_exata: m.chave_exata, fatura: m.fatura, categoria_id: m.categoria_id },
          },
        });
        if (e.origemId) {
          // comprovantes e notas da linha que estava no outro cartão passam para o lançamento juntado
          await this.db.anexoCartao.updateMany({ where: { cartao_lanc_id: e.origemId }, data: { cartao_lanc_id: m.id } });
          const ligs: any[] = await this.db.cartaoLancDocFiscal.findMany({ where: { cartao_lanc_id: e.origemId } });
          for (const g of ligs) await this.db.cartaoLancDocFiscal.upsert({ where: { cartao_lanc_id_doc_id: { cartao_lanc_id: m.id, doc_id: g.doc_id } }, create: { cartao_lanc_id: m.id, doc_id: g.doc_id, valor: g.valor }, update: {} });
          await this.apagarLinhas([e.origemId]);
        }
        juntados++;
        continue;
      }
      const cat = pagamento ? null : e.categoria_id || lembrada;
      if (!e.categoria_id && lembrada && !pagamento) categorizados++;
      const dados = {
        cartao_id: cartao.id, data: l.data, descricao: l.descricao.trim(), documento: (l.documento || '').trim().slice(0, 255), valor: l.valor,
        hash: e.hash, chave_exata: chave, fatura: e.fatura, pagamento, categoria_id: cat, categoria_auto: !e.categoria_id && !!cat,
        observacao: e.observacao || '', importacao_id: imp, manual: false,
      };
      if (e.origemId) await this.db.cartaoLancamento.update({ where: { id: e.origemId }, data: dados });
      else await this.db.cartaoLancamento.create({ data: { id: novoId(), ...dados, criado_em: criado } });
      inseridos++;
    }
    return { inseridos, juntados, duplicados, categorizados };
  }

  private async apagarLinhas(ids: string[]) {
    if (!ids.length) return;
    await this.db.$transaction([
      this.db.anexoCartao.deleteMany({ where: { cartao_lanc_id: { in: ids } } }),
      this.db.cartaoLancDocFiscal.deleteMany({ where: { cartao_lanc_id: { in: ids } } }),
      this.db.cartaoLancamento.deleteMany({ where: { id: { in: ids } } }),
    ]);
  }

  /** Linhas importadas que tinham se juntado a um lançamento manual voltam a ser o lançamento manual. */
  private async voltarParaManual(linhas: any[]) {
    for (const l of linhas) {
      const o = l.manual_original || {};
      await this.db.cartaoLancamento.update({
        where: { id: l.id },
        data: {
          data: o.data, descricao: o.descricao, documento: o.documento || '', hash: o.hash, chave_exata: o.chave_exata || '', fatura: o.fatura,
          manual: true, importacao_id: null, manual_original: Prisma.DbNull,
        },
      });
    }
  }

  @Post(':id/extrato/importar')
  async importar(@Param('id') id: string, @Body() b: any) {
    const v = validar(ImportarIn, b);
    const cartao = await this.cartao(id);
    await this.migrarManuaisAntigos();
    const linhas: any[] = v.linhas.map((l: any) => ({ ...l, valor: round(l.valor, 2) }));
    const hs = hashes(linhas);
    const imp = novoId();
    const r = await this.gravarLinhas(cartao, linhas.map((l, i) => ({ l, hash: hs[i], fatura: v.fatura || faturaDaData(cartao, l.data) })), imp);
    const total = r.inseridos + r.juntados;
    if (total) {
      const datas = linhas.map((l) => l.data).sort();
      await this.db.cartaoImportacao.create({ data: { id: imp, cartao_id: id, arquivo: v.arquivo, formato: v.formato, fatura: v.fatura || '', qtd: total, inicio: datas[0], fim: datas[datas.length - 1], criado_em: agora() } });
    }
    return r;
  }

  @Get(':id/extrato/importacoes')
  async importacoes(@Param('id') id: string) {
    const lista: any[] = await this.db.cartaoImportacao.findMany({ where: { cartao_id: id }, orderBy: { criado_em: 'desc' } });
    const cont = Object.fromEntries((await this.db.cartaoLancamento.groupBy({ by: ['importacao_id'], _count: { _all: true }, where: { importacao_id: { in: lista.map((i) => i.id) } } })).map((g: any) => [g.importacao_id, g._count._all]));
    // importação cujas linhas já foram todas excluídas some da lista
    const vazias = lista.filter((i) => !cont[i.id]).map((i) => i.id);
    if (vazias.length) await this.db.cartaoImportacao.deleteMany({ where: { id: { in: vazias } } });
    return lista.filter((i) => cont[i.id]).map((i) => ({ ...i, qtd: cont[i.id] }));
  }

  @Delete('extrato/importacoes/:imp')
  async desfazerImportacao(@Param('imp') imp: string) {
    const linhas: any[] = await this.db.cartaoLancamento.findMany({ where: { importacao_id: imp } });
    const juntadas = linhas.filter((l) => l.manual_original);
    await this.voltarParaManual(juntadas);
    await this.apagarLinhas(linhas.filter((l) => !l.manual_original).map((l) => l.id));
    await this.db.cartaoImportacao.deleteMany({ where: { id: imp } });
    return { ok: true, excluidos: linhas.length - juntadas.length, voltaram_manuais: juntadas.length };
  }

  /** Passa uma importação inteira para outro cartão (ex.: extrato do Nubank importado no cartão errado). */
  @Post('extrato/importacoes/:imp/mover')
  async moverImportacao(@Param('imp') imp: string, @Body() b: any) {
    const { cartao_id } = validar(z.object({ cartao_id: z.string().min(1) }), b);
    const im = await this.db.cartaoImportacao.findUnique({ where: { id: imp } });
    if (!im) throw erro(404, 'Importação não encontrada');
    if (im.cartao_id === cartao_id) throw erro(400, 'A importação já está neste cartão');
    const destino = await this.cartao(cartao_id);
    await this.migrarManuaisAntigos();
    const linhas: any[] = await this.db.cartaoLancamento.findMany({ where: { importacao_id: imp }, orderBy: [{ data: 'asc' }, { criado_em: 'asc' }] });
    // o que tinha se juntado a lançamento manual deste cartão: o manual fica aqui e a linha do arquivo vai para o outro cartão
    const entradas = linhas.map((l) => ({
      l: { data: l.data, descricao: l.descricao, documento: l.documento, valor: l.valor }, hash: l.hash,
      fatura: im.fatura || faturaDaData(destino, l.data), categoria_id: l.manual_original ? null : l.categoria_id,
      observacao: l.manual_original ? '' : l.observacao, origemId: l.manual_original ? undefined : l.id,
    }));
    await this.voltarParaManual(linhas.filter((l) => l.manual_original));
    await this.db.cartaoImportacao.update({ where: { id: imp }, data: { cartao_id } });
    const r = await this.gravarLinhas(destino, entradas, imp);
    await this.db.cartaoImportacao.update({ where: { id: imp }, data: { qtd: r.inseridos + r.juntados } });
    return { movidas: r.inseridos, juntadas: r.juntados, ja_existiam: r.duplicados, cartao: destino.nome };
  }

  // ---- lançamento manual ----
  @Post(':id/extrato/manual')
  async criarManual(@Param('id') id: string, @Body() b: any) {
    const v = validar(z.object({
      data: zData, descricao: z.string().trim().min(1).max(255), valor: zn(z.number().gt(0)), tipo: z.enum(['compra', 'credito']).default('compra'),
      parcelas: zn(z.number().int().min(1).max(72)).default(1), categoria_id: z.string().nullable().optional(), observacao: z.string().max(500).optional().default(''),
    }), b);
    const cartao = await this.cartao(id);
    await this.migrarManuaisAntigos();
    if (v.categoria_id && !(await this.db.categoria.findUnique({ where: { id: v.categoria_id } }))) throw erro(400, 'Categoria não encontrada');
    const n = v.tipo === 'credito' ? 1 : v.parcelas;
    const centavos = Math.round(v.valor * 100);
    const base = Math.floor(centavos / n);
    const [fa, fm] = faturaDaData(cartao, v.data).split('-').map(Number);
    const compraId = novoId();
    const criado = agora();
    const docs = [...Array(n).keys()].map((i) => {
      const [a, m] = somarMeses(fa, fm, i);
      const cents = i === n - 1 ? centavos - base * (n - 1) : base;
      const lid = novoId();
      return {
        id: lid, cartao_id: id, data: v.data, descricao: n > 1 ? `${v.descricao} - Parcela ${i + 1}/${n}` : v.descricao, documento: '',
        valor: (v.tipo === 'compra' ? -cents : cents) / 100, hash: `manual|${lid}`, chave_exata: normalizar(v.descricao).slice(0, 500),
        fatura: competencia(a, m), pagamento: false, categoria_id: v.categoria_id || null, categoria_auto: false, observacao: v.observacao,
        importacao_id: null, manual: true, compra_id: n > 1 ? compraId : null, criado_em: criado,
      };
    });
    await this.db.cartaoLancamento.createMany({ data: docs });
    return { criados: docs.length, fatura: docs[0].fatura };
  }

  @Put('extrato/:lid')
  async editar(@Param('lid') lid: string, @Body() b: any) {
    const v = validar(EditarIn, b);
    const l = await this.db.cartaoLancamento.findUnique({ where: { id: lid } });
    if (!l) throw erro(404, 'Linha do extrato não encontrada');
    const data: any = {};
    if (v.categoria_id !== undefined) {
      if (v.categoria_id && !(await this.db.categoria.findUnique({ where: { id: v.categoria_id } }))) throw erro(400, 'Categoria não encontrada');
      Object.assign(data, { categoria_id: v.categoria_id || null, categoria_auto: false });
    }
    if (v.observacao !== undefined) data.observacao = v.observacao;
    if (v.pagamento !== undefined) Object.assign(data, { pagamento: v.pagamento, ...(v.pagamento ? { categoria_id: null } : {}) });
    if (v.fatura) data.fatura = v.fatura;
    await this.db.cartaoLancamento.update({ where: { id: lid }, data });
    return { id: lid };
  }

  /** Exclui uma linha; com ?compra=1 exclui todas as parcelas do mesmo lançamento manual. */
  @Delete('extrato/:lid')
  async excluir(@Param('lid') lid: string, @Query('compra') compra?: string) {
    const l = await this.db.cartaoLancamento.findUnique({ where: { id: lid } });
    if (!l) return { ok: true, excluidos: 0 };
    let ids = [lid];
    if (compra && l.compra_id) {
      // só as parcelas que ainda são lançamento manual; as que já foram conferidas com o extrato do banco ficam (são compras reais)
      const irmas: any[] = await this.db.cartaoLancamento.findMany({ where: { compra_id: l.compra_id }, select: { id: true, manual: true } });
      ids = [...new Set([lid, ...irmas.filter((x) => x.manual).map((x) => x.id)])];
      await this.db.cartaoLancamento.updateMany({ where: { compra_id: l.compra_id, manual: false, id: { notIn: ids } }, data: { compra_id: null } });
    }
    await this.apagarLinhas(ids);
    return { ok: true, excluidos: ids.length };
  }

  // ---- comprovantes / notas anexados ----
  @Get('lanc/:lid/anexos')
  anexos(@Param('lid') lid: string) {
    return this.db.anexoCartao.findMany({ where: { cartao_lanc_id: lid }, select: { id: true, tipo: true, nome: true, mime: true, tamanho: true, criado_em: true }, orderBy: { criado_em: 'asc' } });
  }

  @Post('lanc/:lid/anexos')
  async anexar(@Param('lid') lid: string, @Body() body: any) {
    const b = validar(AnexoIn, body);
    if (!(await this.db.cartaoLancamento.findUnique({ where: { id: lid } }))) throw erro(404, 'Linha do extrato não encontrada');
    const a = lerAnexo(b.base64, b.nome);
    const doc = { id: novoId(), cartao_lanc_id: lid, tipo: b.tipo, nome: a.nome, mime: a.mime, tamanho: a.conteudo.length, criado_em: agora() };
    await this.db.anexoCartao.create({ data: { ...doc, conteudo: a.conteudo as any } });
    return doc;
  }

  @Get('anexos/:aid')
  async abrirAnexo(@Param('aid') aid: string, @Query('baixar') baixar: string, @Res() res: any) {
    const a = await this.db.anexoCartao.findUnique({ where: { id: aid } });
    if (!a) return res.status(404).json({ detail: 'Anexo não encontrado' });
    const seguro = a.nome.replace(/[^\w.\- ]/g, '_');
    res.set({ 'Content-Type': a.mime, 'Content-Disposition': `${baixar ? 'attachment' : 'inline'}; filename="${seguro}"; filename*=UTF-8''${encodeURIComponent(a.nome)}` });
    res.send(Buffer.from(a.conteudo));
  }

  @Delete('anexos/:aid')
  async excluirAnexo(@Param('aid') aid: string) {
    const r = await this.db.anexoCartao.deleteMany({ where: { id: aid } });
    return { ok: !!r.count };
  }

  // ---- notas do Fiscal ligadas ----
  @Get('lanc/:lid/fiscais')
  async fiscais(@Param('lid') lid: string, @Query('busca') busca?: string) {
    const l = await this.db.cartaoLancamento.findUnique({ where: { id: lid } });
    if (!l) throw erro(404, 'Linha do extrato não encontrada');
    const ligados = new Set((await this.db.cartaoLancDocFiscal.findMany({ where: { cartao_lanc_id: lid } })).map((x: any) => x.doc_id));
    const d = parseData(l.data);
    const ini = new Date(d.getTime() - 60 * 864e5).toISOString().slice(0, 10);
    const fim = new Date(d.getTime() + 20 * 864e5).toISOString().slice(0, 10);
    const where: any = { situacao: { not: 'cancelada' } };
    const t = (busca || '').trim();
    if (t) where.OR = [{ emitente_nome: { contains: t } }, { numero: { contains: t } }, { emitente_cnpj: { contains: t.replace(/\D/g, '') || t } }];
    else where.data_emissao = { gte: ini, lte: fim };
    const lista: any[] = await this.db.docFiscal.findMany({ where, select: { id: true, tipo: true, numero: true, emitente_nome: true, data_emissao: true, valor: true }, take: 300, orderBy: { data_emissao: 'desc' } });
    const extra = [...ligados].filter((x) => !lista.some((d) => d.id === x));
    if (extra.length) lista.push(...(await this.db.docFiscal.findMany({ where: { id: { in: extra } }, select: { id: true, tipo: true, numero: true, emitente_nome: true, data_emissao: true, valor: true } })));
    const alvo = Math.abs(l.valor);
    return lista
      .map((x) => ({ ...x, ligado: ligados.has(x.id), valor_confere: Math.abs(x.valor - alvo) < 0.01 }))
      .sort((a, b) => Number(b.ligado) - Number(a.ligado) || Number(b.valor_confere) - Number(a.valor_confere) || Math.abs(a.valor - alvo) - Math.abs(b.valor - alvo))
      .slice(0, 80);
  }

  @Put('lanc/:lid/docs-fiscais')
  async ligarDocs(@Param('lid') lid: string, @Body() b: any) {
    const v = validar(DocsIn, b);
    const l = await this.db.cartaoLancamento.findUnique({ where: { id: lid } });
    if (!l) throw erro(404, 'Linha do extrato não encontrada');
    const docs: any[] = v.doc_ids.length ? await this.db.docFiscal.findMany({ where: { id: { in: v.doc_ids } } }) : [];
    if (docs.length !== new Set(v.doc_ids).size) throw erro(400, 'Nota do Fiscal não encontrada');
    let resta = Math.abs(l.valor);
    const dados = docs.map((d) => { const val = round(Math.min(d.valor, Math.max(resta, 0)), 2); resta -= val; return { cartao_lanc_id: lid, doc_id: d.id, valor: val }; });
    await this.db.$transaction([
      this.db.cartaoLancDocFiscal.deleteMany({ where: { cartao_lanc_id: lid } }),
      this.db.cartaoLancDocFiscal.createMany({ data: dados }),
    ]);
    return { id: lid };
  }

  // ---- exportar para a contabilidade ----
  private async dadosExport(id: string, q: any) {
    const cartao = await this.cartao(id);
    const itens = await this.linhas(id, q);
    const mapa = await new MotorContabil(this.prisma).mapa();
    const nomeConta = Object.fromEntries(ANALITICAS.map((c) => [c.codigo, c.nome]));
    for (const i of itens) {
      const m = i.categoria_id ? mapa.get(i.categoria_id) : null;
      const cod = i.pagamento ? '2.1.3.01' : m ? m.conta : '6.2.10';
      i.conta_contabil = `${cod} ${nomeConta[cod] || ''}`.trim();
    }
    const datas = itens.map((i) => i.data).sort();
    const periodo = q.fatura ? `fatura ${mesBR(q.fatura)}` : `${br(q.inicio || datas[0])} a ${br(q.fim || datas[datas.length - 1])}`;
    const nome = limpo(`Cartao ${cartao.nome} - ${q.fatura ? `fatura ${q.fatura}` : `${q.inicio || datas[0] || ''} a ${q.fim || datas[datas.length - 1] || ''}`}`);
    return { cartao, itens, periodo, nome };
  }

  private async excel(d: any): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    const MOEDA = '#,##0.00;[Red]-#,##0.00';
    const ESCURO: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } };
    const CLARO: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
    const topo = (ws: ExcelJS.Worksheet, titulo: string, cols: string[], larguras: number[]) => {
      ws.getCell('A1').value = titulo;
      ws.getCell('A1').font = { size: 14, bold: true };
      ws.getCell('A2').value = `Cartão: ${d.cartao.nome} (${d.cartao.banco})   ·   Período: ${d.periodo}   ·   Gerado em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`;
      ws.getCell('A2').font = { size: 9, color: { argb: 'FF6B7280' } };
      ws.mergeCells(1, 1, 1, cols.length);
      ws.mergeCells(2, 1, 2, cols.length);
      cols.forEach((c, i) => {
        const cel = ws.getCell(4, i + 1);
        cel.value = c;
        cel.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
        cel.fill = ESCURO;
        cel.alignment = { vertical: 'middle', horizontal: c.includes('(R$)') ? 'right' : 'left' };
        ws.getColumn(i + 1).width = larguras[i];
      });
      ws.getRow(4).height = 20;
    };
    const total = (ws: ExcelJS.Worksheet, r: number, ncols: number) => {
      for (let c = 1; c <= ncols; c++) { ws.getCell(r, c).font = { bold: true, size: 10 }; ws.getCell(r, c).fill = CLARO; ws.getCell(r, c).border = { top: { style: 'thin' } }; }
    };

    // 1) extrato
    const ws = wb.addWorksheet('Extrato do cartão', { views: [{ state: 'frozen', ySplit: 4 }], pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    const cols = ['Data', 'Fatura', 'Descrição', 'Tipo', 'Classificação', 'Conta contábil', 'Notas fiscais', 'Anexos', 'Observação', 'Compras (R$)', 'Créditos/estornos (R$)', 'Pagamentos (R$)'];
    topo(ws, 'Extrato do Cartão de Crédito', cols, [11, 9, 42, 14, 34, 38, 26, 8, 28, 14, 16, 14]);
    let r = 4;
    let tc = 0, te = 0, tp = 0;
    for (const i of d.itens) {
      r++;
      const tipo = (i.pagamento ? 'Pagamento' : i.valor < 0 ? 'Compra' : 'Estorno/crédito') + (i.manual ? ' (manual)' : '');
      const notas = i.docs_fiscais.map((n: any) => `${n.tipo === 'nfse' ? 'NFS-e' : 'NF-e'} ${n.numero}`).join(', ');
      const vals: any[] = [new Date(`${i.data}T00:00:00Z`), mesBR(i.fatura), i.descricao, tipo, i.pagamento ? '—' : i.categoria_nome || 'Sem classificação', i.conta_contabil, notas || null, i.anexos_qtd || null, i.observacao || null,
        !i.pagamento && i.valor < 0 ? -i.valor : null, !i.pagamento && i.valor > 0 ? i.valor : null, i.pagamento ? i.valor : null];
      vals.forEach((v, c) => { const cel = ws.getCell(r, c + 1); cel.value = v; cel.font = { size: 10 }; cel.border = { bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } } }; });
      ws.getCell(r, 1).numFmt = 'DD/MM/YYYY';
      for (const c of [10, 11, 12]) ws.getCell(r, c).numFmt = MOEDA;
      if (!i.pagamento && !i.categoria_id) ws.getCell(r, 5).font = { size: 10, color: { argb: 'FFB45309' } };
      if (i.pagamento) tp += i.valor; else if (i.valor < 0) tc -= i.valor; else te += i.valor;
    }
    r++;
    ws.getCell(r, 3).value = 'Totais';
    [[10, tc], [11, te], [12, tp]].forEach(([c, v]) => { ws.getCell(r, c).value = round(v, 2); ws.getCell(r, c).numFmt = MOEDA; });
    total(ws, r, cols.length);
    r += 2;
    ws.getCell(r, 3).value = 'Despesa líquida do período (compras − créditos)';
    ws.getCell(r, 10).value = round(tc - te, 2);
    ws.getCell(r, 10).numFmt = MOEDA;
    ws.getCell(r, 3).font = { bold: true };
    ws.getCell(r, 10).font = { bold: true };

    // 2) resumo por classificação
    const wr = wb.addWorksheet('Resumo por classificação');
    topo(wr, 'Resumo por classificação contábil', ['Classificação', 'Conta contábil', 'Qtd.', 'Valor líquido (R$)'], [40, 44, 8, 18]);
    const grupos: Record<string, { cls: string; conta: string; n: number; v: number }> = {};
    for (const i of d.itens.filter((x: any) => !x.pagamento)) {
      const k = `${i.categoria_nome || 'Sem classificação'}|${i.conta_contabil}`;
      const g = (grupos[k] ||= { cls: i.categoria_nome || 'Sem classificação', conta: i.conta_contabil, n: 0, v: 0 });
      g.n++; g.v += -i.valor;
    }
    r = 4;
    for (const g of Object.values(grupos).sort((a, b) => b.v - a.v)) {
      r++;
      [g.cls, g.conta, g.n, round(g.v, 2)].forEach((v, c) => { wr.getCell(r, c + 1).value = v as any; wr.getCell(r, c + 1).font = { size: 10 }; });
      wr.getCell(r, 4).numFmt = MOEDA;
    }
    r++;
    wr.getCell(r, 1).value = 'Total';
    wr.getCell(r, 4).value = round(tc - te, 2);
    wr.getCell(r, 4).numFmt = MOEDA;
    total(wr, r, 4);

    // 3) faturas
    const wf = wb.addWorksheet('Faturas');
    topo(wf, 'Resumo por fatura', ['Fatura (vencimento)', 'Compras (R$)', 'Créditos/estornos (R$)', 'Total da fatura (R$)', 'Pagamentos no extrato (R$)'], [20, 16, 20, 18, 22]);
    const fat: Record<string, number[]> = {};
    for (const i of d.itens) {
      const f = (fat[i.fatura || ''] ||= [0, 0, 0]);
      if (i.pagamento) f[2] += i.valor; else if (i.valor < 0) f[0] -= i.valor; else f[1] += i.valor;
    }
    r = 4;
    for (const [k, [c, e, p]] of Object.entries(fat).sort()) {
      r++;
      [mesBR(k) || '—', round(c, 2), round(e, 2), round(c - e, 2), round(p, 2)].forEach((v, i) => { wf.getCell(r, i + 1).value = v as any; if (i) wf.getCell(r, i + 1).numFmt = MOEDA; });
    }
    wf.addRow([]);
    wf.getCell(r + 2, 1).value = 'Como foi lançado na contabilidade: cada compra é despesa no mês da compra (débito na conta da classificação, crédito em 2.1.3.01 Cartões de crédito a pagar). O pagamento da fatura no banco baixa o 2.1.3.01.';
    wf.getCell(r + 2, 1).font = { size: 9, italic: true, color: { argb: 'FF6B7280' } };
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  @Get(':id/extrato/exportar.xlsx')
  async exportarXlsx(@Param('id') id: string, @Query() q: any, @Res() res: any) {
    const d = await this.dadosExport(id, q);
    const buf = await this.excel(d);
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': disp(`${d.nome}.xlsx`) });
    res.send(buf);
  }

  @Get(':id/extrato/exportar.zip')
  async exportarZip(@Param('id') id: string, @Query() q: any, @Res() res: any) {
    const d = await this.dadosExport(id, q);
    const zip = new JSZip();
    zip.file(`${d.nome}.xlsx`, await this.excel(d));
    const porId = Object.fromEntries(d.itens.map((i: any) => [i.id, i]));
    // notas do Fiscal ligadas (XML)
    const docIds = [...new Set(d.itens.flatMap((i: any) => i.docs_fiscais.map((x: any) => x.id)))];
    const xmls: any[] = docIds.length ? await this.db.docFiscal.findMany({ where: { id: { in: docIds } }, select: { id: true, tipo: true, numero: true, emitente_nome: true, chave: true, xml: true } }) : [];
    const semXml: string[] = [];
    const usadasXml = new Set<string>();
    for (const x of xmls) {
      // todos os XML numa pasta só, com o nome "NF. número - Fornecedor.xml"
      let rot = limpo(`NF. ${x.numero || 's-n'}` + (x.emitente_nome ? ` - ${x.emitente_nome}` : '')).slice(0, 150);
      if (!x.xml) { semXml.push(`${rot} - chave ${x.chave}`); continue; }
      if (usadasXml.has(rot.toLowerCase())) rot = `${rot} (${String(x.chave || '').slice(-6)})`;
      usadasXml.add(rot.toLowerCase());
      zip.file(`Notas fiscais/${rot}.xml`, x.xml);
    }
    if (xmls.length) {
      const entradas: NotaEntrada[] = xmls.map((x: any) => ({ xml: x.xml, numero: `${x.tipo === 'nfse' ? 'NFS-e ' : ''}${x.numero}`, fornecedor: x.emitente_nome, chave: x.chave }));
      const lidas = entradas.map((e) => (e.xml ? lerNfe(e.xml) : null)).filter(Boolean) as any[];
      const classificar = await classificacaoDosItens(this.db, lidas.map((n) => ({ chave: n.chave, cnpj: n.cnpj, codigos: n.itens.map((i: any) => i.codigo) })));
      const cfg = await (this.db as any).configFiscal.findUnique({ where: { id: 'principal' } }).catch(() => null);
      zip.file('Notas fiscais/Resumo das notas.xlsx', await planilhaNotas(entradas, cfg?.uf || 'SP', classificar));
    }
    if (semXml.length) zip.file('Notas fiscais/NOTAS SEM XML COMPLETO.txt', 'Estas notas aparecem só como resumo no Fiscal (sem o XML completo):\r\n\r\n' + semXml.join('\r\n'));
    // comprovantes e notas anexados
    const ids = d.itens.map((i: any) => i.id);
    const anexos: any[] = ids.length ? await this.db.anexoCartao.findMany({ where: { cartao_lanc_id: { in: ids } }, orderBy: { criado_em: 'asc' } }) : [];
    const usados = new Set<string>();
    for (const a of anexos) {
      const l = porId[a.cartao_lanc_id];
      const pasta = limpo(`${l.data} - ${limpo(l.descricao).slice(0, 70)} - ${valorTxt(l.valor)}`);
      let arq = limpo(`${NOMES_TIPO[a.tipo] || 'Outro'} - ${a.nome}`);
      let caminho = `Comprovantes e notas/${pasta}/${arq}`;
      for (let n = 2; usados.has(caminho.toLowerCase()); n++) caminho = `Comprovantes e notas/${pasta}/${arq.replace(/(\.\w+)?$/, ` (${n})$1`)}`;
      usados.add(caminho.toLowerCase());
      zip.file(caminho, Buffer.from(a.conteudo));
    }
    const semComprovante = d.itens.filter((i: any) => !i.pagamento && i.valor < 0 && !i.anexos_qtd && !i.docs_fiscais.length);
    if (semComprovante.length) {
      zip.file('COMPRAS SEM COMPROVANTE.txt', 'Compras do cartão sem comprovante nem nota fiscal ligada:\r\n\r\n' +
        semComprovante.map((i: any) => `${br(i.data)}  ${valorTxt(i.valor).padStart(14)}  ${i.descricao}`).join('\r\n'));
    }
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': disp(`${d.nome}.zip`) });
    res.send(buf);
  }
}
