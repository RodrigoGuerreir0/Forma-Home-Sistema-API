import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../prisma.service';
import { agora, erro, hoje, isoData, novoId, parseData, round, somarDias, validar, zData, zn } from '../common/util';
import { parser } from '../fiscal/sefaz';
import { acharLinhas, formatarLinha, lerBoleto, soDigitos } from './linha-digitavel';

// Formas de pagamento da NF-e que indicam pagamento a prazo/boleto (15 = boleto, 90 = sem pagamento, 99 = outros)
const FORMAS_PRAZO = new Set(['15', '90', '99']);
const FORMAS_NOME: Record<string, string> = { '15': 'Boleto', '90': 'A prazo', '99': 'Outros' };

const lista = (x: any): any[] => (x == null ? [] : Array.isArray(x) ? x : [x]);
const txt = (x: any): string => (x == null ? '' : typeof x === 'object' ? String(x['#text'] ?? '') : String(x)).trim();
const numBR = (s: any): number => {
  if (typeof s === 'number') return s;
  let t = String(s ?? '').replace(/[^\d,.-]/g, '');
  if (!t) return 0;
  if (t.includes(',')) t = t.replace(/\./g, '').replace(',', '.');
  return Number(t) || 0;
};
const dataBR = (s: any): string | null => {
  if (s instanceof Date && !isNaN(s.getTime())) return s.toISOString().slice(0, 10);
  const t = String(s ?? '').trim();
  let m = t.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = t.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/(\d{2})\/(\d{2})\/(\d{2})\b/);
  if (m) return `20${m[3]}-${m[2]}-${m[1]}`;
  return null;
};

const ImportarIn = z.object({ nome: z.string().default(''), conteudo: z.string().default(''), texto: z.string().default('') });
const ManualIn = z.object({
  linha: z.string().default(''),
  beneficiario: z.string().default(''),
  beneficiario_cnpj: z.string().default(''),
  vencimento: zData.nullable().optional(),
  valor: zn(z.number().gt(0)).optional(),
});
const LancarIn = z.object({
  descricao: z.string().trim().min(1),
  fornecedor: z.string().default(''),
  categoria_id: z.string().nullable().optional(),
  vencimento: zData,
  valor: zn(z.number().gt(0)),
});
const VincularIn = z.object({ conta_pagar_id: z.string().min(1) });

type NovoBoleto = {
  chave_unica: string; origem: string; doc_fiscal_id?: string | null; numero_nf?: string; parcela?: string;
  beneficiario?: string; beneficiario_cnpj?: string; vencimento?: string | null; valor: number;
  linha_digitavel?: string; banco?: string; forma?: string; observacao?: string;
};

/** Boletos emitidos contra o CNPJ: parcelas (duplicatas) das NF-e recebidas + lista do DDA importada do banco. */
@Controller('api/boletos')
export class BoletosController {
  constructor(private readonly db: PrismaService) {}

  // ---------- leitura das parcelas que vêm dentro das NF-e ----------
  private async sincronizarNfe(): Promise<number> {
    const db: any = this.db;
    const jaLidas = new Set<string>(
      (await db.boleto.findMany({ where: { origem: 'nfe' }, select: { doc_fiscal_id: true } })).map((b: any) => b.doc_fiscal_id),
    );
    const marcadas = await db.config.findUnique({ where: { id: 'boletos_nfe_sem_parcela' } }).catch(() => null);
    const semParcela = new Set<string>(Array.isArray(marcadas?.dados) ? marcadas.dados : []);
    const docs = await db.docFiscal.findMany({
      where: { tipo: 'nfe', resumo: false, xml: { not: null } },
      select: { id: true, chave: true, xml: true, situacao: true, emitente_cnpj: true, emitente_nome: true, numero: true, valor: true },
    });
    let novos = 0;
    let mudouSem = false;
    for (const d of docs) {
      if (jaLidas.has(d.id) || semParcela.has(d.id)) continue;
      let inf: any;
      try {
        const x = parser.parse(d.xml);
        inf = x?.nfeProc?.NFe?.infNFe || x?.NFe?.infNFe;
      } catch { inf = null; }
      if (!inf) { semParcela.add(d.id); mudouSem = true; continue; }
      const formas = lista(inf.pag?.detPag).map((p: any) => txt(p.tPag));
      const aPrazo = !formas.length || formas.some((f) => FORMAS_PRAZO.has(f));
      const dups = lista(inf.cobr?.dup);
      if (!aPrazo || !dups.length) { semParcela.add(d.id); mudouSem = true; continue; }
      const forma = FORMAS_NOME[formas.find((f) => FORMAS_PRAZO.has(f)) || ''] || 'Duplicata';
      for (const [i, dup] of dups.entries()) {
        const n = txt(dup.nDup) || String(i + 1).padStart(3, '0');
        await this.criar({
          chave_unica: `nfe:${d.chave}:${n}`, origem: 'nfe', doc_fiscal_id: d.id, numero_nf: d.numero,
          parcela: dups.length > 1 ? `${i + 1}/${dups.length}` : 'única',
          beneficiario: d.emitente_nome, beneficiario_cnpj: d.emitente_cnpj,
          vencimento: txt(dup.dVenc).slice(0, 10) || null, valor: round(numBR(txt(dup.vDup)), 2), forma,
          status: d.situacao === 'cancelada' ? 'ignorado' : undefined,
          observacao: d.situacao === 'cancelada' ? 'NF-e cancelada' : '',
        } as any);
        novos++;
      }
    }
    if (mudouSem) {
      await db.config.upsert({
        where: { id: 'boletos_nfe_sem_parcela' },
        create: { id: 'boletos_nfe_sem_parcela', dados: [...semParcela] },
        update: { dados: [...semParcela] },
      }).catch(() => null);
    }
    return novos;
  }

  /** Cria o boleto; se já existir um igual vindo da NF-e (mesmo fornecedor, valor e vencimento), completa aquele. */
  private async criar(b: NovoBoleto & { status?: string }): Promise<'novo' | 'completado' | 'existente'> {
    const db: any = this.db;
    if (await db.boleto.findUnique({ where: { chave_unica: b.chave_unica } })) return 'existente';
    if (b.origem !== 'nfe' && b.linha_digitavel) {
      const parecido = await db.boleto.findFirst({
        where: {
          linha_digitavel: '', valor: { gte: b.valor - 0.01, lte: b.valor + 0.01 }, vencimento: b.vencimento || undefined,
          ...(b.beneficiario_cnpj ? { beneficiario_cnpj: b.beneficiario_cnpj } : {}),
        },
      });
      if (parecido) {
        await db.boleto.update({ where: { id: parecido.id }, data: { linha_digitavel: b.linha_digitavel, banco: b.banco || parecido.banco } });
        return 'completado';
      }
    }
    await db.boleto.create({
      data: {
        id: novoId(), criado_em: agora(), status: b.status || 'pendente',
        chave_unica: b.chave_unica, origem: b.origem, doc_fiscal_id: b.doc_fiscal_id || null, numero_nf: b.numero_nf || '',
        parcela: b.parcela || '', beneficiario: (b.beneficiario || '').slice(0, 255), beneficiario_cnpj: soDigitos(b.beneficiario_cnpj || '').slice(0, 14),
        vencimento: b.vencimento || null, valor: round(b.valor, 2), linha_digitavel: b.linha_digitavel || '', banco: b.banco || '',
        forma: b.forma || '', observacao: (b.observacao || '').slice(0, 500),
      },
    });
    return 'novo';
  }

  // ---------- lista ----------
  @Get()
  async listar(@Query('status') status = 'pendente') {
    const db: any = this.db;
    const novos = await this.sincronizarNfe();
    const h = hoje();
    const todos = await db.boleto.findMany({ orderBy: [{ vencimento: 'asc' }, { beneficiario: 'asc' }] });
    const filtrados = status === 'todos' ? todos : todos.filter((b: any) => b.status === status);

    // contas a pagar ligadas
    const ids = todos.map((b: any) => b.conta_pagar_id).filter(Boolean);
    const contas = ids.length ? await db.contaPagar.findMany({ where: { id: { in: ids } } }) : [];
    const contaPorId = new Map(contas.map((c: any) => [c.id, c]));

    // sugestões: conta a pagar parecida já lançada, ou pagamento parecido no extrato
    const pend = filtrados.filter((b: any) => b.status === 'pendente');
    const ligadas = new Set(ids);
    let abertas: any[] = [];
    let saidas: any[] = [];
    if (pend.length) {
      const datas = pend.map((b: any) => b.vencimento).filter(Boolean).sort();
      const ini = datas.length ? isoData(somarDias(parseData(datas[0]), -10)) : h;
      const fim = datas.length ? isoData(somarDias(parseData(datas[datas.length - 1]), 10)) : h;
      abertas = await db.contaPagar.findMany({ where: { vencimento: { gte: ini, lte: fim } } });
      saidas = await db.lancamento.findMany({
        where: { data: { gte: ini, lte: fim }, valor: { lt: 0 }, transf_espelho: false },
        select: { id: true, data: true, descricao: true, valor: true },
      });
    }
    const perto = (a: string | null, b: string, dias: number) =>
      !!a && Math.abs(parseData(a).getTime() - parseData(b).getTime()) <= dias * 86400000;

    // últimas categorias usadas para o mesmo beneficiário (pelo CNPJ dos boletos já lançados ou pelo nome do fornecedor da conta)
    const nomeSimples = (s: any) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const catsPorCnpj: Record<string, string[]> = {};
    const catsPorNome: Record<string, string[]> = {};
    const junta = (m: Record<string, string[]>, k: string, cat: string) => {
      if (!k || !cat) return;
      const xs = (m[k] ||= []);
      if (!xs.includes(cat) && xs.length < 3) xs.push(cat);
    };
    if (pend.length) {
      const comCat: any[] = await db.contaPagar.findMany({
        where: { categoria_id: { not: null } }, select: { id: true, fornecedor: true, categoria_id: true }, orderBy: { vencimento: 'desc' }, take: 3000,
      });
      const catDaConta = new Map<string, string>(comCat.map((c) => [c.id, c.categoria_id]));
      for (const b of todos) if (b.conta_pagar_id && b.beneficiario_cnpj) junta(catsPorCnpj, b.beneficiario_cnpj, catDaConta.get(b.conta_pagar_id) || '');
      for (const c of comCat) junta(catsPorNome, nomeSimples(c.fornecedor), c.categoria_id);
    }
    const categoriasDe = (b: any): string[] => {
      const out: string[] = [...(catsPorCnpj[b.beneficiario_cnpj] || [])];
      for (const c of catsPorNome[nomeSimples(b.beneficiario)] || []) if (!out.includes(c)) out.push(c);
      return out.slice(0, 3);
    };

    const itens = filtrados.map((b: any) => {
      const conta: any = b.conta_pagar_id ? contaPorId.get(b.conta_pagar_id) : null;
      let sugestao: any = null;
      if (b.status === 'pendente') {
        const c = abertas.find((c) => !ligadas.has(c.id) && Math.abs(c.valor - b.valor) <= 0.05 && perto(b.vencimento, c.vencimento, 7));
        if (c) sugestao = { tipo: 'conta', id: c.id, descricao: c.descricao, vencimento: c.vencimento, valor: c.valor, status: c.status };
        else {
          const l = saidas.find((l) => Math.abs(-l.valor - b.valor) <= 0.05 && perto(b.vencimento, l.data, 10));
          if (l) sugestao = { tipo: 'pago', id: l.id, descricao: l.descricao, data: l.data, valor: -l.valor };
        }
      }
      return {
        ...b,
        linha_formatada: formatarLinha(b.linha_digitavel),
        dias: b.vencimento ? Math.round((parseData(b.vencimento).getTime() - parseData(h).getTime()) / 86400000) : null,
        conta: conta ? { id: conta.id, descricao: conta.descricao, status: conta.status, vencimento: conta.vencimento, data_pagamento: conta.data_pagamento } : null,
        sugestao,
        categorias_sugeridas: b.status === 'pendente' ? categoriasDe(b) : [],
      };
    });

    const pendentes = todos.filter((b: any) => b.status === 'pendente');
    const em7 = isoData(somarDias(parseData(h), 7));
    const r = (xs: any[]) => ({ qtd: xs.length, valor: round(xs.reduce((a, b) => a + b.valor, 0), 2) });
    return {
      hoje: h,
      novos_da_nfe: novos,
      contagem: {
        pendente: pendentes.length,
        lancado: todos.filter((b: any) => b.status === 'lancado').length,
        ignorado: todos.filter((b: any) => b.status === 'ignorado').length,
        todos: todos.length,
      },
      resumo: {
        pendentes: r(pendentes),
        vencidos: r(pendentes.filter((b: any) => b.vencimento && b.vencimento < h)),
        proximos_7: r(pendentes.filter((b: any) => b.vencimento && b.vencimento >= h && b.vencimento <= em7)),
        sem_linha: pendentes.filter((b: any) => !b.linha_digitavel).length,
      },
      itens,
    };
  }

  // ---------- importar lista do DDA (Excel, CSV ou texto copiado do internet banking) ----------
  @Post('importar')
  async importar(@Body() body: unknown) {
    const b = validar(ImportarIn, body);
    let registros: NovoBoleto[] = [];
    let texto = b.texto || '';
    if (b.conteudo) {
      const buf = Buffer.from(b.conteudo.split(',').pop() || '', 'base64');
      const nome = b.nome.toLowerCase();
      if (nome.endsWith('.xlsx')) {
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(buf as any);
        const linhas: any[][] = [];
        wb.eachSheet((ws) => ws.eachRow({ includeEmpty: false }, (row) => {
          const vals = (row.values as any[]).slice(1).map((v) => (v && typeof v === 'object' && 'text' in v ? v.text : v && typeof v === 'object' && 'result' in v ? v.result : v));
          linhas.push(vals);
        }));
        registros = this.deTabela(linhas);
        texto += '\n' + linhas.map((l) => l.join(' ; ')).join('\n');
      } else if (nome.endsWith('.xls') || nome.endsWith('.pdf')) {
        throw erro(400, 'Este tipo de arquivo não pode ser lido. No internet banking, exporte a lista do DDA em Excel (.xlsx) ou CSV, ou copie o texto da tela e cole no campo de texto.');
      } else {
        let s = buf.toString('utf8');
        if (s.includes('�')) s = buf.toString('latin1');
        texto += '\n' + s;
        const sep = [';', '\t', ','].map((c) => [c, (s.split('\n')[0] || '').split(c).length] as const).sort((a, b) => b[1] - a[1])[0][0];
        registros = this.deTabela(s.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split(sep).map((c) => c.replace(/^"|"$/g, '').trim())));
      }
    } else if (texto) {
      const linhasTxt = texto.split(/\r?\n/).filter((l) => l.trim());
      const sep = linhasTxt.some((l) => l.includes('\t')) ? '\t' : linhasTxt.some((l) => l.includes(';')) ? ';' : null;
      if (sep) registros = this.deTabela(linhasTxt.map((l) => l.split(sep).map((c) => c.trim())));
    }

    // linhas digitáveis soltas no texto que não vieram da tabela
    const jaTem = new Set(registros.map((r) => r.linha_digitavel).filter(Boolean));
    for (const l of acharLinhas(texto)) {
      if (jaTem.has(l)) continue;
      const lb = lerBoleto(l)!;
      registros.push({ chave_unica: `ld:${l}`, origem: 'arquivo', valor: lb.valor, vencimento: lb.vencimento, linha_digitavel: l, banco: lb.banco, forma: 'Boleto (DDA)' });
    }
    if (!registros.length) {
      throw erro(400, 'Não encontrei boletos nesse conteúdo. O arquivo precisa ter as colunas de beneficiário, vencimento e valor, ou as linhas digitáveis dos boletos.');
    }
    const cont = { novo: 0, completado: 0, existente: 0 };
    for (const r of registros) cont[await this.criar(r)]++;
    return { encontrados: registros.length, novos: cont.novo, completados: cont.completado, repetidos: cont.existente };
  }

  /** Converte uma tabela (linhas x colunas) em boletos, descobrindo as colunas pelo título. */
  private deTabela(linhas: any[][]): NovoBoleto[] {
    const norm = (s: any) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    let cab = -1;
    const col: Record<string, number> = {};
    for (let i = 0; i < Math.min(linhas.length, 30); i++) {
      const l = linhas[i].map(norm);
      const venc = l.findIndex((c) => /venc/.test(c));
      const valor = l.findIndex((c) => /valor/.test(c) && !/pago|juros|multa|desconto|abatimento/.test(c));
      if (venc >= 0 && valor >= 0) {
        cab = i;
        col.venc = venc;
        col.valor = valor;
        col.benef = l.findIndex((c) => /benefici|cedente|favorecido|sacador|emissor|razao|fornecedor|nome/.test(c));
        col.doc = l.findIndex((c) => /cnpj|cpf|documento/.test(c) && !/numero do doc|n. doc|nosso/.test(c));
        col.linha = l.findIndex((c) => /linha|barra|codigo/.test(c));
        break;
      }
    }
    if (cab < 0) return [];
    const out: NovoBoleto[] = [];
    for (const l of linhas.slice(cab + 1)) {
      const valor = round(numBR(l[col.valor]), 2);
      const venc = dataBR(l[col.venc]);
      if (!valor || !venc) continue;
      const linhaTxt = col.linha >= 0 ? soDigitos(String(l[col.linha] ?? '')) : '';
      const lb = linhaTxt ? lerBoleto(linhaTxt) : null;
      const benef = col.benef >= 0 ? String(l[col.benef] ?? '').trim() : '';
      const doc = col.doc >= 0 ? soDigitos(String(l[col.doc] ?? '')) : '';
      out.push({
        chave_unica: lb ? `ld:${lb.linha}` : `dda:${doc || benef}:${venc}:${valor.toFixed(2)}`.slice(0, 120),
        origem: 'arquivo', beneficiario: benef, beneficiario_cnpj: doc.length === 14 || doc.length === 11 ? doc : '',
        vencimento: venc, valor, linha_digitavel: lb?.linha || '', banco: lb?.banco || '', forma: 'Boleto (DDA)',
      });
    }
    return out;
  }

  // ---------- incluir um boleto pela linha digitável ----------
  @Post('ler-linha')
  lerLinha(@Body() body: any) {
    const lb = lerBoleto(String(body?.linha || ''));
    if (!lb) throw erro(400, 'Linha digitável inválida. Ela deve ter 47 números (boleto bancário).');
    return { ...lb, linha_formatada: formatarLinha(lb.linha) };
  }

  @Post()
  async incluir(@Body() body: unknown) {
    const b = validar(ManualIn, body);
    const lb = b.linha ? lerBoleto(b.linha) : null;
    if (b.linha && !lb) throw erro(400, 'Linha digitável inválida. Ela deve ter 47 números (boleto bancário).');
    const valor = b.valor || lb?.valor || 0;
    const vencimento = b.vencimento || lb?.vencimento || null;
    if (!valor) throw erro(400, 'Informe o valor do boleto.');
    if (!vencimento) throw erro(400, 'Informe o vencimento do boleto.');
    const r = await this.criar({
      chave_unica: lb ? `ld:${lb.linha}` : `man:${novoId()}`, origem: 'manual', beneficiario: b.beneficiario, beneficiario_cnpj: b.beneficiario_cnpj,
      vencimento, valor, linha_digitavel: lb?.linha || '', banco: lb?.banco || '', forma: 'Boleto',
    });
    if (r === 'existente') throw erro(400, 'Este boleto já está na lista.');
    return { ok: true, resultado: r };
  }

  // ---------- ações ----------
  private async pegar(id: string) {
    const b = await (this.db as any).boleto.findUnique({ where: { id } });
    if (!b) throw erro(404, 'Boleto não encontrado.');
    return b;
  }

  @Post(':id/lancar')
  async lancar(@Param('id') id: string, @Body() body: unknown) {
    const db: any = this.db;
    const bol = await this.pegar(id);
    if (bol.conta_pagar_id) throw erro(400, 'Este boleto já foi lançado no contas a pagar.');
    const b = validar(LancarIn, body);
    const obs = [
      bol.numero_nf ? `NF ${bol.numero_nf}${bol.parcela ? ` · parcela ${bol.parcela}` : ''}` : '',
      bol.linha_digitavel ? `Linha digitável: ${formatarLinha(bol.linha_digitavel)}` : '',
      'Lançado pela tela de Boletos.',
    ].filter(Boolean).join('\n');
    const contaId = novoId();
    await db.$transaction([
      db.contaPagar.create({
        data: {
          id: contaId, descricao: b.descricao.slice(0, 255), fornecedor: b.fornecedor.slice(0, 255), categoria_id: b.categoria_id || null,
          valor: round(b.valor, 2), vencimento: b.vencimento, observacao: obs, status: 'aberta', criado_em: agora(),
        },
      }),
      db.boleto.update({ where: { id }, data: { conta_pagar_id: contaId, status: 'lancado' } }),
    ]);
    return { ok: true, conta_pagar_id: contaId };
  }

  @Post(':id/vincular')
  async vincular(@Param('id') id: string, @Body() body: unknown) {
    const db: any = this.db;
    await this.pegar(id);
    const { conta_pagar_id } = validar(VincularIn, body);
    if (!(await db.contaPagar.findUnique({ where: { id: conta_pagar_id } }))) throw erro(404, 'Conta a pagar não encontrada.');
    if (await db.boleto.findFirst({ where: { conta_pagar_id, NOT: { id } } })) throw erro(400, 'Essa conta a pagar já está ligada a outro boleto.');
    await db.boleto.update({ where: { id }, data: { conta_pagar_id, status: 'lancado' } });
    return { ok: true };
  }

  @Post(':id/ignorar')
  async ignorar(@Param('id') id: string, @Body() body: any) {
    await this.pegar(id);
    const motivo = String(body?.motivo || '').slice(0, 200);
    await (this.db as any).boleto.update({ where: { id }, data: { status: 'ignorado', ...(motivo ? { observacao: motivo } : {}) } });
    return { ok: true };
  }

  @Post(':id/restaurar')
  async restaurar(@Param('id') id: string) {
    await this.pegar(id);
    await (this.db as any).boleto.update({ where: { id }, data: { status: 'pendente', conta_pagar_id: null } });
    return { ok: true };
  }
}
