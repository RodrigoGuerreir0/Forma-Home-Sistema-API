import { Body, Controller, Delete, Get, Param, Post, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import JSZip from 'jszip';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../prisma.service';
import { agora, erro, novoId, validar } from '../common/util';
import {
  abrirCertificado, Certificado, cienciaOperacao, cifrar, CODIGO_UF, danfse, decifrar, distribuicaoNFe, distribuicaoNFSe, parser, registrar,
} from './sefaz';

const CertIn = z.object({ arquivo: z.string().min(10), senha: z.string().min(1), uf: z.string().length(2).default('SP') });
const UMA_HORA = 60 * 60 * 1000;

const arr = (v: any) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const t = (v: any) => (v === undefined || v === null ? '' : typeof v === 'object' ? String(v['#text'] ?? '') : String(v));
const num = (v: any) => Number(t(v)) || 0;

/** Lê os dados principais de um XML de NF-e (completa ou resumo). */
function lerNFe(xml: string) {
  const j = parser.parse(xml);
  if (j.resNFe) {
    const r = j.resNFe;
    return {
      chave: t(r.chNFe), emitente_cnpj: t(r.CNPJ) || t(r.CPF), emitente_nome: t(r.xNome), numero: t(r.chNFe).substring(25, 34).replace(/^0+/, ''),
      serie: t(r.chNFe).substring(22, 25).replace(/^0+/, '') || '0', data_emissao: t(r.dhEmi).slice(0, 10), valor: num(r.vNF),
      situacao: t(r.cSitNFe) === '3' ? 'cancelada' : t(r.cSitNFe) === '2' ? 'denegada' : 'autorizada', resumo: true, xml: null as string | null,
    };
  }
  const nfe = j.nfeProc?.NFe || j.NFe;
  const inf = nfe?.infNFe;
  if (!inf) return null;
  const chave = t(j.nfeProc?.protNFe?.infProt?.chNFe) || t(inf['@_Id']).replace(/^NFe/, '');
  const itens = arr(inf.det).map((d: any) => t(d.prod?.xProd)).filter(Boolean);
  return {
    chave, emitente_cnpj: t(inf.emit?.CNPJ) || t(inf.emit?.CPF), emitente_nome: t(inf.emit?.xNome), numero: t(inf.ide?.nNF), serie: t(inf.ide?.serie),
    data_emissao: (t(inf.ide?.dhEmi) || t(inf.ide?.dEmi)).slice(0, 10), valor: num(inf.total?.ICMSTot?.vNF), situacao: 'autorizada', resumo: false, xml,
    descricao: itens.slice(0, 3).join('; ') + (itens.length > 3 ? ` e mais ${itens.length - 3}` : ''),
  };
}

/** Lê os dados principais de um XML de NFS-e do padrão nacional. */
function lerNFSe(xml: string, chaveLote: string) {
  const j = parser.parse(xml);
  const inf = j.NFSe?.infNFSe;
  if (!inf) return null;
  const dps = inf.DPS?.infDPS || {};
  return {
    chave: chaveLote || t(inf['@_Id']).replace(/^NFS/, ''),
    emitente_cnpj: t(inf.emit?.CNPJ) || t(inf.emit?.CPF) || t(dps.prest?.CNPJ), emitente_nome: t(inf.emit?.xNome) || t(dps.prest?.xNome),
    numero: t(inf.nNFSe), serie: t(dps.serie), data_emissao: (t(dps.dhEmi) || t(inf.dhProc)).slice(0, 10),
    valor: num(inf.valores?.vLiq) || num(dps.valores?.vServPrest?.vServ),
    tomador_cnpj: t(dps.toma?.CNPJ) || t(dps.toma?.CPF),
    descricao: t(dps.serv?.cServ?.xDescServ) || t(inf.xTribNac) || '',
    situacao: 'autorizada', resumo: false, xml,
  };
}

/** Pasta de cada NFS-e no .zip exportado (serviços tomados por plataforma, afiliados e demais). */
function pastaNfse(cnpj: string, nome: string, texto: string): string {
  const raiz = String(cnpj || '').replace(/\D/g, '').slice(0, 8);
  const n = String(nome || '').toLowerCase();
  // Mercado Livre: Ebazar (03007331) e Mercado Pago (10573521)
  if (['03007331', '10573521'].includes(raiz) || /mercado ?livre|mercadolivre|ebazar|mercado ?pago/.test(n)) return '01. Serviços Tomados - Mercado Livre';
  if (raiz === '35635824' || /shopee|shps/.test(n)) return '02. Serviços Tomados - Shopee';
  if (raiz === '27415911' || /tik ?tok|bytedance/.test(n)) return '03. Serviços Tomados - TikTok';
  if (/afiliad|comiss[aã]o|divulga[cç]|influenc|creator|criador de conte|publi(cidade)? em rede|parceria/i.test(String(texto || '').slice(0, 20000))) return '04. Afiliados';
  return '05. Serviços Tomados';
}

@Controller('api/fiscal')
export class FiscalController {
  constructor(private readonly db: PrismaService) {}

  private async config() {
    return (await this.db.configFiscal.findUnique({ where: { id: 'principal' } })) ||
      this.db.configFiscal.create({ data: { id: 'principal' } });
  }

  private async certificado(): Promise<Certificado> {
    const c = await this.config();
    if (!c.pfx || !c.senha_cifrada) throw erro(400, 'Cadastre o certificado digital A1 na aba "Certificado digital".');
    const cert = abrirCertificado(Buffer.from(c.pfx), decifrar(c.senha_cifrada));
    if (new Date(cert.validade) < new Date()) throw erro(400, 'O certificado digital está vencido. Cadastre o certificado novo.');
    return cert;
  }

  // ---------- certificado ----------
  @Get('certificado')
  async verCertificado() {
    const c = await this.config();
    return {
      configurado: !!c.pfx, cnpj: c.cnpj, titular: c.titular, validade: c.validade, uf: c.uf,
      dias_para_vencer: c.validade ? Math.floor((new Date(c.validade).getTime() - Date.now()) / 86400000) : null,
      ufs: Object.keys(CODIGO_UF).sort(),
    };
  }

  @Post('certificado')
  async salvarCertificado(@Body() body: any) {
    const b = validar(CertIn, body);
    const pfx = Buffer.from(b.arquivo.replace(/^data:[^,]*,/, ''), 'base64');
    let cert: Certificado;
    try {
      cert = abrirCertificado(pfx, b.senha);
    } catch (e: any) {
      throw erro(400, e.message);
    }
    if (!cert.cnpj) throw erro(400, 'Este certificado não tem CNPJ. Use o certificado e-CNPJ (A1) da empresa.');
    if (new Date(cert.validade) < new Date()) throw erro(400, 'Este certificado está vencido.');
    const atual = await this.config();
    const mudouCnpj = atual.cnpj && atual.cnpj !== cert.cnpj;
    await this.db.configFiscal.update({
      where: { id: 'principal' },
      data: {
        pfx: new Uint8Array(pfx) as any, senha_cifrada: cifrar(b.senha), cnpj: cert.cnpj, titular: cert.titular, validade: cert.validade, uf: b.uf.toUpperCase(),
        ...(mudouCnpj ? { ult_nsu_nfe: '000000000000000', max_nsu_nfe: '000000000000000', ult_nsu_nfse: 0, proxima_nfe: null, proxima_nfse: null, msg_nfe: null, msg_nfse: null, sinc_nfe_em: null, sinc_nfse_em: null } : {}),
      },
    });
    return this.verCertificado();
  }

  @Delete('certificado')
  async removerCertificado() {
    await this.config();
    await this.db.configFiscal.update({ where: { id: 'principal' }, data: { pfx: null, senha_cifrada: null } });
    return { ok: true };
  }

  // ---------- status da busca ----------
  @Get('status')
  async status() {
    const c = await this.config();
    const [nfe, nfse, resumos] = await Promise.all([
      this.db.docFiscal.count({ where: { tipo: 'nfe' } }), this.db.docFiscal.count({ where: { tipo: 'nfse' } }),
      this.db.docFiscal.count({ where: { tipo: 'nfe', resumo: true } }),
    ]);
    return {
      certificado: !!c.pfx, cnpj: c.cnpj,
      nfe: { total: nfe, sem_xml: resumos, ultima: c.sinc_nfe_em, proxima: c.proxima_nfe, mensagem: c.msg_nfe },
      nfse: { total: nfse, ultima: c.sinc_nfse_em, proxima: c.proxima_nfse, mensagem: c.msg_nfse },
    };
  }

  // ---------- busca de documentos ----------
  private async gravar(tipo: string, d: any, nsu: string) {
    if (!d?.chave) return false;
    const existe = await this.db.docFiscal.findUnique({ where: { chave: d.chave } });
    const base = {
      emitente_cnpj: d.emitente_cnpj || '', emitente_nome: d.emitente_nome || '', numero: d.numero || '', serie: d.serie || '',
      data_emissao: d.data_emissao || '', valor: d.valor || 0, descricao: String(d.descricao || '').slice(0, 500),
    };
    if (existe) {
      if (d.resumo && !existe.resumo) return false; // já temos o XML completo
      await this.db.docFiscal.update({
        where: { id: existe.id },
        data: { ...base, resumo: d.resumo, xml: d.xml ?? existe.xml, nsu, atualizado_em: agora(), ...(existe.situacao === 'cancelada' ? {} : { situacao: d.situacao }) },
      });
      return false;
    }
    await this.db.docFiscal.create({
      data: { id: novoId(), tipo, chave: d.chave, nsu, ...base, situacao: d.situacao || 'autorizada', resumo: !!d.resumo, xml: d.xml, criado_em: agora(), atualizado_em: agora() },
    });
    return true;
  }

  private async marcarCancelada(chave: string) {
    if (chave) await this.db.docFiscal.updateMany({ where: { chave }, data: { situacao: 'cancelada', atualizado_em: agora() } });
  }

  private amostras = new Set<string>();
  private contagem: Record<string, number> = {};
  private amostra(tipo: string, xml: string) {
    if (this.amostras.has(tipo)) return;
    this.amostras.add(tipo);
    registrar(`AMOSTRA ${tipo}: ${xml.slice(0, 3000)}`);
  }

  private async processarDocNFe(doc: { nsu: string; schema: string; xml: string }) {
    this.amostra('nfe:' + doc.schema, doc.xml);
    this.contagem[doc.schema] = (this.contagem[doc.schema] || 0) + 1;
    if (doc.schema.startsWith('resNFe') || doc.schema.startsWith('procNFe')) return this.gravar('nfe', lerNFe(doc.xml), doc.nsu);
    if (doc.schema.startsWith('resEvento') || doc.schema.startsWith('procEventoNFe')) {
      const j = parser.parse(doc.xml);
      const ev = j.resEvento || j.procEventoNFe?.evento?.infEvento || {};
      if (t(ev.tpEvento) === '110111') await this.marcarCancelada(t(ev.chNFe));
    }
    return false;
  }

  private async sincronizarNFe(cert: Certificado, forcar = false) {
    const c = await this.config();
    if (!forcar && c.proxima_nfe && new Date(c.proxima_nfe) > new Date()) {
      const hora = new Date(c.proxima_nfe).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
      return { novas: 0, mensagem: `NF-e: a SEFAZ só permite nova consulta a partir das ${hora} (regra deles, para evitar bloqueio).` };
    }
    let ult = c.ult_nsu_nfe;
    let novas = 0;
    let mensagem = '';
    let proxima: string | null = null;
    for (let i = 0; i < 400; i++) {
      const r = await distribuicaoNFe(cert, c.uf, { ultNSU: ult });
      registrar(`NF-e distNSU ult=${ult} -> cStat ${r.cStat} ${r.xMotivo} ultNSU=${r.ultNSU} maxNSU=${r.maxNSU} docs=${r.docs.length}`);
      if (r.cStat === '137') { // nenhum documento novo
        if (r.ultNSU) ult = r.ultNSU;
        proxima = new Date(Date.now() + UMA_HORA).toISOString();
        mensagem = 'NF-e: busca em dia, nenhuma nota nova.';
        break;
      }
      if (r.cStat === '656') { // consumo indevido: precisa esperar 1 hora
        proxima = new Date(Date.now() + UMA_HORA).toISOString();
        mensagem = 'NF-e: a SEFAZ pediu para aguardar 1 hora antes de consultar de novo.';
        break;
      }
      if (r.cStat !== '138') {
        mensagem = `NF-e: a SEFAZ recusou a consulta (${r.cStat} - ${r.xMotivo}).`;
        break;
      }
      for (const d of r.docs) if (await this.processarDocNFe(d)) novas++;
      ult = r.ultNSU;
      await this.db.configFiscal.update({ where: { id: 'principal' }, data: { ult_nsu_nfe: ult, max_nsu_nfe: r.maxNSU } });
      if (r.ultNSU >= r.maxNSU) {
        proxima = new Date(Date.now() + UMA_HORA).toISOString();
        mensagem = `NF-e: busca concluída, ${novas} nota(s) nova(s).`;
        break;
      }
    }
    registrar(`NF-e tipos recebidos: ${JSON.stringify(this.contagem)}`);
    this.contagem = {};
    if (!mensagem) mensagem = `NF-e: ${novas} nota(s) nova(s). Ainda há documentos na SEFAZ; clique em Buscar de novo para continuar.`;
    await this.db.configFiscal.update({ where: { id: 'principal' }, data: { ult_nsu_nfe: ult, proxima_nfe: proxima, sinc_nfe_em: agora(), msg_nfe: mensagem } });
    return { novas, mensagem };
  }

  private async sincronizarNFSe(cert: Certificado) {
    const c = await this.config();
    let ult = c.ult_nsu_nfse;
    let novas = 0;
    let mensagem = '';
    for (let i = 0; i < 40; i++) {
      const r = await distribuicaoNFSe(cert, ult + 1);
      registrar(`NFS-e DFe nsu=${ult + 1} -> ${r.status} docs=${r.docs.length} ${r.erros.join('; ')}`);
      if (!r.docs.length) {
        mensagem = r.erros.length && !/NENHUM/i.test(r.status) ? `NFS-e: ${r.erros.join('; ')}` : `NFS-e: busca concluída, ${novas} nota(s) nova(s).`;
        break;
      }
      for (const d of r.docs) {
        if (/EVENTO/i.test(d.tipo)) {
          if (/e101101|cancel/i.test(d.xml.slice(0, 3000)) || String(d.tipoEvento || '').includes('101101')) await this.marcarCancelada(d.chave);
        } else if (d.xml) {
          this.amostra('nfse:' + d.tipo, d.xml);
          const n = lerNFSe(d.xml, d.chave);
          if (!n) registrar(`NFS-e não reconhecida nsu=${d.nsu}`);
          if (n && n.emitente_cnpj !== cert.cnpj && (await this.gravar('nfse', n, String(d.nsu)))) novas++;
        }
        ult = Math.max(ult, d.nsu);
      }
      await this.db.configFiscal.update({ where: { id: 'principal' }, data: { ult_nsu_nfse: ult } });
      if (r.docs.length < 50) {
        mensagem = `NFS-e: busca concluída, ${novas} nota(s) nova(s).`;
        break;
      }
    }
    await this.db.configFiscal.update({ where: { id: 'principal' }, data: { ult_nsu_nfse: ult, sinc_nfse_em: agora(), msg_nfse: mensagem } });
    return { novas, mensagem };
  }

  /** Volta a ler as NFS-e desde o começo (não apaga nada). */
  @Post('nfse/reler')
  async relerNfse() {
    await this.config();
    await this.db.configFiscal.update({ where: { id: 'principal' }, data: { ult_nsu_nfse: 0 } });
    return { ok: true };
  }

  @Post('sincronizar')
  async sincronizar(@Query('tipo') tipo = 'todas') {
    const cert = await this.certificado();
    const out: any = { mensagens: [] as string[], novas: 0 };
    for (const [k, fn] of [['nfe', () => this.sincronizarNFe(cert)], ['nfse', () => this.sincronizarNFSe(cert)]] as const) {
      if (tipo !== 'todas' && tipo !== k) continue;
      try {
        const r = await fn();
        out.novas += r.novas;
        out.mensagens.push(r.mensagem);
      } catch (e: any) {
        registrar(`Erro ${k}: ${e?.stack || e}`);
        const msg = `${k === 'nfe' ? 'NF-e' : 'NFS-e'}: ${e?.message || 'erro ao consultar'}`;
        out.mensagens.push(msg);
        await this.db.configFiscal.update({ where: { id: 'principal' }, data: k === 'nfe' ? { msg_nfe: msg, sinc_nfe_em: agora() } : { msg_nfse: msg, sinc_nfse_em: agora() } });
      }
    }
    return out;
  }

  // ---------- lista e arquivos ----------
  private filtroDocs(q: any) {
    const where: any = {};
    if (q.tipo === 'nfe' || q.tipo === 'nfse') where.tipo = q.tipo;
    if (q.inicio || q.fim) where.data_emissao = { ...(q.inicio ? { gte: q.inicio } : {}), ...(q.fim ? { lte: q.fim } : {}) };
    if (q.situacao) where.situacao = q.situacao;
    if (q.busca) where.OR = [{ emitente_nome: { contains: q.busca } }, { emitente_cnpj: { contains: q.busca.replace(/\D/g, '') || q.busca } },
      { numero: { contains: q.busca } }, { chave: { contains: q.busca } }];
    return where;
  }

  /** Exporta as notas do filtro: planilha Excel + XMLs (pastas NF-e e NFS-e) num arquivo .zip */
  @Get('documentos-exportar.zip')
  async exportar(@Query() q: any, @Res() res: any) {
    const docs = await this.db.docFiscal.findMany({ where: this.filtroDocs(q), orderBy: [{ tipo: 'asc' }, { data_emissao: 'asc' }] });
    if (!docs.length) return res.status(404).json({ detail: 'Nenhuma nota no filtro escolhido.' });
    const chaves = docs.filter((d) => d.tipo === 'nfe').map((d) => d.chave);
    const importadas = new Set(chaves.length ? (await this.db.notaCompra.findMany({ where: { chave_acesso: { in: chaves } }, select: { chave_acesso: true } })).map((x) => x.chave_acesso) : []);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Notas recebidas');
    ws.columns = [
      { header: 'Tipo', key: 'tipo', width: 8 }, { header: 'Emissão', key: 'data', width: 12 }, { header: 'Número', key: 'numero', width: 10 },
      { header: 'Série', key: 'serie', width: 6 }, { header: 'Emitente', key: 'emitente', width: 40 }, { header: 'CNPJ/CPF', key: 'cnpj', width: 18 },
      { header: 'Valor (R$)', key: 'valor', width: 13 }, { header: 'Situação', key: 'situacao', width: 11 }, { header: 'Manifestação', key: 'manif', width: 16 },
      { header: 'XML completo', key: 'xml', width: 13 }, { header: 'Entrada no estoque', key: 'estoque', width: 17 }, { header: 'Descrição', key: 'desc', width: 50 },
      { header: 'Chave de acesso', key: 'chave', width: 50 }, { header: 'Pasta', key: 'pasta', width: 34 },
    ];
    const fmtDoc = (d: string) => d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d;
    const zip = new JSZip();
    const usadasNfse = new Set<string>();
    for (const d of docs) {
      ws.addRow({
        tipo: d.tipo === 'nfe' ? 'NF-e' : 'NFS-e', data: (d.data_emissao || '').split('-').reverse().join('/'), numero: d.numero, serie: d.serie,
        emitente: d.emitente_nome, cnpj: fmtDoc(d.emitente_cnpj), valor: d.valor, situacao: d.situacao, manif: d.manifestacao || '',
        xml: d.xml ? 'Sim' : 'Não (só resumo)', estoque: d.tipo === 'nfe' ? (importadas.has(d.chave) ? 'Sim' : 'Não') : '', desc: d.descricao, chave: d.chave,
        pasta: d.tipo === 'nfe' ? 'NF-e' : pastaNfse(d.emitente_cnpj, d.emitente_nome, `${d.descricao || ''} ${d.xml || ''}`),
      });
      if (!d.xml) continue;
      if (d.tipo === 'nfe') { zip.file(`NF-e/NFe${d.chave}.xml`, d.xml); continue; }
      // NFS-e: separadas nas pastas de serviços tomados, com o nome "NF. número - Prestador.xml"
      const pasta = pastaNfse(d.emitente_cnpj, d.emitente_nome, `${d.descricao || ''} ${d.xml}`);
      let arq = `NF. ${d.numero || 's-n'} - ${d.emitente_nome || d.emitente_cnpj}`.replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150);
      if (usadasNfse.has(`${pasta}/${arq}`.toLowerCase())) arq = `${arq} (${d.chave.slice(-6)})`;
      usadasNfse.add(`${pasta}/${arq}`.toLowerCase());
      zip.file(`${pasta}/${arq}.xml`, d.xml);
    }
    ws.getRow(1).font = { bold: true };
    ws.getColumn('valor').numFmt = '#,##0.00';
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: 'A1', to: 'N1' };
    zip.file('Notas recebidas.xlsx', await wb.xlsx.writeBuffer());
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    const nome = ['notas-recebidas', q.inicio, q.fim].filter(Boolean).join('_') + '.zip';
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${nome}"` });
    res.send(buf);
  }

  @Get('documentos')
  async documentos(@Query() q: any) {
    const where = this.filtroDocs(q);
    const docs = await this.db.docFiscal.findMany({ where, orderBy: [{ data_emissao: 'desc' }, { criado_em: 'desc' }], take: 3000, omit: { xml: true } as any });
    const chaves = docs.filter((d) => d.tipo === 'nfe').map((d) => d.chave);
    const importadas = new Set(chaves.length ? (await this.db.notaCompra.findMany({ where: { chave_acesso: { in: chaves } }, select: { chave_acesso: true } })).map((n) => n.chave_acesso) : []);
    return docs.map((d: any) => ({ ...d, xml: undefined, importada: importadas.has(d.chave) }));
  }

  private async doc(id: string) {
    const d = await this.db.docFiscal.findUnique({ where: { id } });
    if (!d) throw erro(404, 'Nota não encontrada');
    return d;
  }

  @Get('documentos/:id/xml')
  async xml(@Param('id') id: string, @Query('baixar') baixar: string, @Res() res: any) {
    const d = await this.doc(id);
    if (!d.xml) return res.status(404).json({ detail: 'O XML completo desta nota ainda não está disponível. Use "Pedir XML completo".' });
    const nome = `${d.tipo === 'nfe' ? 'NFe' : 'NFSe'}${d.chave}.xml`;
    res.set({ 'Content-Type': 'application/xml; charset=utf-8', 'Content-Disposition': `${baixar ? 'attachment' : 'inline'}; filename="${nome}"` });
    res.send(d.xml);
  }

  @Get('documentos/:id/pdf')
  async pdf(@Param('id') id: string, @Query('baixar') baixar: string, @Res() res: any) {
    const d = await this.doc(id);
    try {
      if (d.tipo !== 'nfse') throw new Error('Para NF-e use a opção "Imprimir".');
      const pdf = await danfse(await this.certificado(), d.chave);
      res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `${baixar ? 'attachment' : 'inline'}; filename="NFSe-${d.numero || d.chave}.pdf"` });
      res.send(pdf);
    } catch (e: any) {
      // PDF oficial fora do ar: mostra a versão para imprimir gerada a partir do XML
      registrar(`PDF oficial indisponível para ${d.chave}: ${e?.message}`);
      res.redirect(302, `/api/fiscal/documentos/${id}/espelho`);
    }
  }

  /** Página para imprimir / salvar em PDF a NF-e (espelho da nota). */
  @Get('documentos/:id/espelho')
  async espelho(@Param('id') id: string, @Res() res: any) {
    const d = await this.doc(id);
    if (!d.xml) return res.status(404).send('<p style="font-family:sans-serif">O XML completo desta nota ainda não está disponível.</p>');
    const esc = (s: any) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const brl = (v: any) => (Number(t(v)) || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    const br = (iso: string) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');
    const doc = (c: string) => (c.length === 14 ? c.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : c);
    let corpo = '';
    const j = parser.parse(d.xml);
    if (d.tipo === 'nfe') {
      const inf = (j.nfeProc?.NFe || j.NFe)?.infNFe || {};
      const e = inf.emit || {}, de = inf.dest || {}, tot = inf.total?.ICMSTot || {};
      const itens = arr(inf.det).map((x: any) => `<tr><td>${esc(t(x.prod?.cProd))}</td><td>${esc(t(x.prod?.xProd))}</td><td>${esc(t(x.prod?.NCM))}</td><td>${esc(t(x.prod?.CFOP))}</td><td>${esc(t(x.prod?.uCom))}</td><td class="n">${esc(t(x.prod?.qCom))}</td><td class="n">${brl(x.prod?.vUnCom)}</td><td class="n">${brl(x.prod?.vProd)}</td></tr>`).join('');
      corpo = `<h1>NF-e nº ${esc(t(inf.ide?.nNF))} · Série ${esc(t(inf.ide?.serie))}</h1>
        <p class="chave">Chave de acesso: ${esc(d.chave)}<br>Emissão: ${br(t(inf.ide?.dhEmi) || t(inf.ide?.dEmi))} · Natureza: ${esc(t(inf.ide?.natOp))} · Protocolo: ${esc(t(j.nfeProc?.protNFe?.infProt?.nProt))}</p>
        <div class="g"><section><h2>Emitente</h2><b>${esc(t(e.xNome))}</b><br>CNPJ ${doc(t(e.CNPJ))} · IE ${esc(t(e.IE))}<br>${esc(t(e.enderEmit?.xLgr))}, ${esc(t(e.enderEmit?.nro))} · ${esc(t(e.enderEmit?.xMun))}/${esc(t(e.enderEmit?.UF))}</section>
        <section><h2>Destinatário</h2><b>${esc(t(de.xNome))}</b><br>CNPJ ${doc(t(de.CNPJ) || t(de.CPF))} · IE ${esc(t(de.IE))}<br>${esc(t(de.enderDest?.xLgr))}, ${esc(t(de.enderDest?.nro))} · ${esc(t(de.enderDest?.xMun))}/${esc(t(de.enderDest?.UF))}</section></div>
        <h2>Produtos</h2><table><tr><th>Código</th><th>Descrição</th><th>NCM</th><th>CFOP</th><th>Un</th><th class="n">Qtd</th><th class="n">V. unit.</th><th class="n">V. total</th></tr>${itens}</table>
        <h2>Totais</h2><table class="tot"><tr><td>Produtos</td><td class="n">${brl(tot.vProd)}</td><td>Frete</td><td class="n">${brl(tot.vFrete)}</td><td>Desconto</td><td class="n">${brl(tot.vDesc)}</td></tr>
        <tr><td>ICMS</td><td class="n">${brl(tot.vICMS)}</td><td>ICMS ST</td><td class="n">${brl(tot.vST)}</td><td>IPI</td><td class="n">${brl(tot.vIPI)}</td></tr>
        <tr><td colspan="4"></td><td><b>Valor da nota</b></td><td class="n"><b>${brl(tot.vNF)}</b></td></tr></table>
        ${t(inf.infAdic?.infCpl) ? `<h2>Informações complementares</h2><p class="obs">${esc(t(inf.infAdic?.infCpl))}</p>` : ''}`;
    } else {
      const inf = j.NFSe?.infNFSe || {};
      const dps = inf.DPS?.infDPS || {};
      corpo = `<h1>NFS-e nº ${esc(t(inf.nNFSe))}</h1><p class="chave">Chave: ${esc(d.chave)} · Emissão: ${br(t(dps.dhEmi) || t(inf.dhProc))}</p>
        <div class="g"><section><h2>Prestador</h2><b>${esc(t(inf.emit?.xNome))}</b><br>CNPJ ${doc(t(inf.emit?.CNPJ))}</section>
        <section><h2>Tomador</h2><b>${esc(t(dps.toma?.xNome))}</b><br>CNPJ ${doc(t(dps.toma?.CNPJ) || t(dps.toma?.CPF))}</section></div>
        <h2>Serviço</h2><p class="obs">${esc(t(dps.serv?.cServ?.xDescServ))}</p>
        <h2>Valores</h2><table class="tot"><tr><td>Valor do serviço</td><td class="n">${brl(dps.valores?.vServPrest?.vServ)}</td><td>Valor líquido</td><td class="n"><b>${brl(inf.valores?.vLiq)}</b></td></tr></table>`;
    }
    res.set({ 'Content-Type': 'text/html; charset=utf-8' });
    res.send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>${d.tipo === 'nfe' ? 'NF-e' : 'NFS-e'} ${esc(d.numero)} - ${esc(d.emitente_nome)}</title>
      <style>body{font-family:Arial,sans-serif;font-size:12px;color:#111;max-width:900px;margin:24px auto;padding:0 16px}h1{font-size:18px;margin:0}h2{font-size:12px;text-transform:uppercase;color:#555;margin:16px 0 4px}
      .chave{color:#444}.g{display:grid;grid-template-columns:1fr 1fr;gap:12px}section{border:1px solid #ccc;border-radius:4px;padding:8px}table{width:100%;border-collapse:collapse}
      th,td{border:1px solid #ccc;padding:4px;text-align:left}.n{text-align:right}.obs{white-space:pre-wrap;border:1px solid #ccc;padding:8px;border-radius:4px}
      .aviso{color:#777;font-size:10px;margin-top:16px}.bt{position:fixed;top:12px;right:12px;padding:8px 14px;background:#047857;color:#fff;border:0;border-radius:6px;cursor:pointer}
      @media print{.bt{display:none}body{margin:0}}</style></head><body><button class="bt" onclick="print()">Imprimir / Salvar PDF</button>${corpo}
      <p class="aviso">Espelho gerado pelo sistema Forma Home a partir do XML oficial. Documento sem valor fiscal; o documento oficial é o XML.</p></body></html>`);
  }

  private async buscarPorChave(cert: Certificado, chave: string) {
    try {
      const c = await this.config();
      const r = await distribuicaoNFe(cert, c.uf, { chave });
      registrar(`consChNFe ${chave} -> ${r.cStat} ${r.xMotivo} docs=${r.docs.length}`);
      for (const doc of r.docs) await this.processarDocNFe(doc);
    } catch (e: any) {
      registrar(`consChNFe ${chave} erro: ${e?.message}`);
    }
  }

  /**
   * NF-e só com resumo: tenta baixar o XML completo.
   * 1) pede pela chave; 2) se não vier, registra a Ciência da Operação (prazo de 10 dias);
   * 3) fora do prazo, só com a Confirmação da Operação — que precisa ser pedida pelo usuário (evento=confirmacao).
   */
  @Post('documentos/:id/ciencia')
  async ciencia(@Param('id') id: string, @Body() body: any) {
    const evento = body?.evento === 'confirmacao' ? 'confirmacao' : 'ciencia';
    const d = await this.doc(id);
    if (d.tipo !== 'nfe') throw erro(400, 'Isso só existe para NF-e.');
    const cert = await this.certificado();
    const pronto = async () => !(await this.doc(id)).resumo;
    await this.buscarPorChave(cert, d.chave);
    if (await pronto()) return { ok: true, xml_completo: true, mensagem: 'XML completo baixado.' };

    const precisa = evento === 'confirmacao' ? d.manifestacao !== 'confirmada' : !d.manifestacao;
    if (precisa) {
      const tp = evento === 'confirmacao' ? '210200' : '210210';
      const r = await cienciaOperacao(cert, d.chave, tp);
      registrar(`Manifestação ${tp} ${d.chave}: ${r.cStatLote} / ${r.cStat} ${r.xMotivo}`);
      if (r.cStat === '596' && evento === 'ciencia') {
        return {
          ok: false, precisa_confirmacao: true,
          mensagem: 'A SEFAZ só aceita a "Ciência da Operação" até 10 dias depois da emissão, e esta nota é mais antiga.',
        };
      }
      if (!['135', '136', '573'].includes(r.cStat)) throw erro(400, `A SEFAZ não aceitou o pedido: ${r.cStat} - ${r.xMotivo}`);
      await this.db.docFiscal.update({ where: { id }, data: { manifestacao: evento === 'confirmacao' ? 'confirmada' : 'ciencia', manifestado_em: agora() } });
      await this.buscarPorChave(cert, d.chave);
    }
    const ok = await pronto();
    return {
      ok: true, xml_completo: ok,
      mensagem: ok ? 'XML completo baixado.' : 'Pedido registrado na SEFAZ. O XML completo costuma ficar disponível em alguns minutos: clique em "Buscar notas novas" mais tarde.',
    };
  }
}
