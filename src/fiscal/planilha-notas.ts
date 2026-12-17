import ExcelJS from 'exceljs';
import { parser } from './sefaz';

/**
 * Planilha "Resumo das notas.xlsx" que vai dentro da pasta "Notas fiscais" do relatório para a contabilidade.
 * Lê o XML de cada nota (fornecedor, quantidades, valores, impostos) e estima o DIFAL de ICMS.
 *
 * DIFAL (empresa do Simples Nacional comprando de outro estado):
 *  - é devido quando o item é para USO E CONSUMO ou ATIVO IMOBILIZADO;
 *  - insumo que vira produto (produção) não paga DIFAL na regra geral;
 *  - cálculo "base dupla" (LC 190/2022): base = (valor − ICMS interestadual) ÷ (1 − alíquota interna);
 *    DIFAL = base × alíquota interna − ICMS interestadual.
 * É uma estimativa: a alíquota interna usada é a geral do estado (alguns produtos têm alíquota própria).
 */

// alíquota interna geral (modal) + fundo de pobreza, 2026
const ALIQ_INTERNA: Record<string, number> = {
  AC: 19, AL: 20, AP: 18, AM: 20, BA: 20.5, CE: 20, DF: 20, ES: 17, GO: 19, MA: 23, MT: 17, MS: 17, MG: 18, PA: 19,
  PB: 20, PR: 19.5, PE: 20.5, PI: 22.5, RJ: 22, RN: 20, RS: 17, RO: 19.5, RR: 20, SC: 17, SP: 18, SE: 20, TO: 20,
};
const SUL_SUDESTE = ['SP', 'RJ', 'MG', 'PR', 'SC', 'RS'];

export type Destino = 'producao' | 'uso_consumo' | 'imobilizado' | '';
const DESTINO_NOME: Record<string, string> = { producao: 'Produção (insumo)', uso_consumo: 'Uso e consumo', imobilizado: 'Ativo imobilizado', '': 'Não classificado' };

export interface NotaEntrada { xml?: string | null; numero?: string; fornecedor?: string; chave?: string }

const arr = (v: any) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const num = (v: any) => { const n = parseFloat(String(v ?? '').replace(',', '.')); return isFinite(n) ? n : 0; };
const r2 = (v: number) => Math.round(v * 100) / 100;
const primeiro = (o: any) => (o && typeof o === 'object' ? (Object.values(o)[0] as any) || {} : {});

function aliqInterestadual(ufOrig: string, ufDest: string, origemProduto: string, pICMS: number): number {
  if (['4', '7', '12'].includes(String(pICMS))) return pICMS;
  if (['1', '2', '3', '8'].includes(origemProduto)) return 4;
  if (SUL_SUDESTE.includes(ufOrig) && !SUL_SUDESTE.includes(ufDest)) return 7;
  return 12;
}

/** Lê a NF-e e devolve os dados da nota e dos itens (ou null se não for NF-e de produto). */
export function lerNfe(xml: string) {
  let doc: any;
  try { doc = parser.parse(xml); } catch { return null; }
  const inf = doc?.nfeProc?.NFe?.infNFe || doc?.NFe?.infNFe;
  if (!inf) return null;
  const ide = inf.ide || {}, emit = inf.emit || {}, dest = inf.dest || {};
  const tot = inf.total?.ICMSTot || {};
  const itens = arr(inf.det).map((d: any, k: number) => {
    const p = d.prod || {}, imp = d.imposto || {};
    const icms = primeiro(imp.ICMS);
    const ipi = imp.IPI?.IPITrib || {};
    const pis = primeiro(imp.PIS), cof = primeiro(imp.COFINS);
    return {
      indice: k, codigo: String(p.cProd || ''), descricao: String(p.xProd || ''), ncm: String(p.NCM || ''), cfop: String(p.CFOP || ''),
      unidade: String(p.uCom || ''), quantidade: num(p.qCom), valor_unit: num(p.vUnCom), valor_prod: num(p.vProd),
      frete: num(p.vFrete), seguro: num(p.vSeg), desconto: num(p.vDesc), outros: num(p.vOutro),
      origem: String(icms.orig ?? ''), cst: String(icms.CST ?? icms.CSOSN ?? ''), p_icms: num(icms.pICMS), v_icms: num(icms.vICMS),
      v_icms_st: num(icms.vICMSST), v_ipi: num(ipi.vIPI), v_pis: num(pis.vPIS), v_cofins: num(cof.vCOFINS),
    };
  });
  const emissao = String(ide.dhEmi || ide.dEmi || '').slice(0, 10);
  return {
    numero: String(ide.nNF || ''), serie: String(ide.serie || ''), emissao,
    fornecedor: String(emit.xNome || ''), cnpj: String(emit.CNPJ || emit.CPF || ''), uf_origem: String(emit.enderEmit?.UF || ''),
    uf_destino: String(dest.enderDest?.UF || ''), crt: String(emit.CRT || ''), chave: String(inf['@_Id'] || '').replace(/^NFe/, ''),
    v_prod: num(tot.vProd), v_frete: num(tot.vFrete), v_seg: num(tot.vSeg), v_desc: num(tot.vDesc), v_outro: num(tot.vOutro),
    v_ipi: num(tot.vIPI), v_icms: num(tot.vICMS), v_st: num(tot.vST), v_pis: num(tot.vPIS), v_cofins: num(tot.vCOFINS), v_nf: num(tot.vNF),
    itens,
  };
}

/** Busca no banco se cada item foi lançado como insumo de produção, uso e consumo ou imobilizado. */
export async function classificacaoDosItens(db: any, notas: { chave: string; cnpj: string; codigos: string[] }[]) {
  const chaves = notas.map((n) => n.chave).filter(Boolean);
  const imob = chaves.length ? await db.ativoImobilizado.findMany({ where: { nf_chave: { in: chaves } }, select: { nf_origem_id: true } }) : [];
  const imobSet = new Set<string>(imob.map((x: any) => x.nf_origem_id).filter(Boolean));
  const ors = notas.filter((n) => n.cnpj && n.codigos.length).map((n) => ({ cnpj_fornecedor: n.cnpj, codigo_produto_xml: { in: n.codigos } }));
  const mapas = ors.length ? await db.mapaXml.findMany({ where: { OR: ors } }) : [];
  const insIds = [...new Set(mapas.map((m: any) => m.insumo_id))];
  const insumos = insIds.length ? await db.insumo.findMany({ where: { id: { in: insIds } }, select: { id: true, grupo: true } }) : [];
  const grupo = Object.fromEntries(insumos.map((i: any) => [i.id, i.grupo]));
  const porCodigo: Record<string, string> = {};
  for (const m of mapas) porCodigo[`${m.cnpj_fornecedor}|${m.codigo_produto_xml}`] = grupo[m.insumo_id] || '';
  return (chave: string, cnpj: string, codigo: string, indice: number): Destino => {
    if (imobSet.has(`nf|${chave}|${indice}`)) return 'imobilizado';
    const g = porCodigo[`${cnpj}|${codigo}`];
    return g === 'uso_consumo' ? 'uso_consumo' : g === 'producao' ? 'producao' : '';
  };
}

export async function planilhaNotas(entradas: NotaEntrada[], ufEmpresa: string,
  classificar: (chave: string, cnpj: string, codigo: string, indice: number) => Destino): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const wsN = wb.addWorksheet('Notas', { views: [{ state: 'frozen', ySplit: 1 }] });
  const wsI = wb.addWorksheet('Itens', { views: [{ state: 'frozen', ySplit: 1 }] });
  const wsA = wb.addWorksheet('Como ler');
  const moeda = '#,##0.00';

  wsN.columns = [
    { header: 'NF', key: 'numero', width: 10 }, { header: 'Série', key: 'serie', width: 6 }, { header: 'Emissão', key: 'emissao', width: 11 },
    { header: 'Fornecedor', key: 'fornecedor', width: 38 }, { header: 'CNPJ', key: 'cnpj', width: 17 }, { header: 'Regime do fornecedor', key: 'regime', width: 18 },
    { header: 'UF origem', key: 'uf_origem', width: 9 }, { header: 'UF destino', key: 'uf_destino', width: 9 },
    { header: 'Qtd. itens', key: 'qtd_itens', width: 9 }, { header: 'Qtd. total', key: 'qtd_total', width: 10 },
    { header: 'Valor produtos', key: 'v_prod', width: 14 }, { header: 'Frete', key: 'v_frete', width: 11 }, { header: 'Seguro', key: 'v_seg', width: 10 },
    { header: 'Outras despesas', key: 'v_outro', width: 12 }, { header: 'Desconto', key: 'v_desc', width: 11 },
    { header: 'IPI', key: 'v_ipi', width: 11 }, { header: 'ICMS', key: 'v_icms', width: 11 }, { header: 'ICMS-ST', key: 'v_st', width: 11 },
    { header: 'PIS', key: 'v_pis', width: 10 }, { header: 'COFINS', key: 'v_cofins', width: 10 }, { header: 'Valor da nota', key: 'v_nf', width: 14 },
    { header: 'Paga DIFAL?', key: 'difal_sit', width: 13 }, { header: 'DIFAL estimado', key: 'difal', width: 14 },
    { header: 'Observação', key: 'obs', width: 60 }, { header: 'Chave de acesso', key: 'chave', width: 48 },
  ];
  wsI.columns = [
    { header: 'NF', key: 'numero', width: 10 }, { header: 'Fornecedor', key: 'fornecedor', width: 32 }, { header: 'Código', key: 'codigo', width: 14 },
    { header: 'Descrição', key: 'descricao', width: 44 }, { header: 'NCM', key: 'ncm', width: 11 }, { header: 'CFOP', key: 'cfop', width: 7 },
    { header: 'Un.', key: 'unidade', width: 6 }, { header: 'Quantidade', key: 'quantidade', width: 11 }, { header: 'Valor unit.', key: 'valor_unit', width: 12 },
    { header: 'Valor produto', key: 'valor_prod', width: 13 }, { header: 'Frete', key: 'frete', width: 10 }, { header: 'Desconto', key: 'desconto', width: 10 },
    { header: 'IPI', key: 'v_ipi', width: 10 }, { header: 'ICMS', key: 'v_icms', width: 10 }, { header: 'ICMS-ST', key: 'v_icms_st', width: 10 },
    { header: 'PIS', key: 'v_pis', width: 9 }, { header: 'COFINS', key: 'v_cofins', width: 9 },
    { header: 'Uso do item', key: 'destino', width: 18 }, { header: 'Alíq. interestadual %', key: 'aliq_inter', width: 12 },
    { header: 'Alíq. interna destino %', key: 'aliq_interna', width: 12 }, { header: 'Valor base DIFAL', key: 'base_valor', width: 13 },
    { header: 'Paga DIFAL?', key: 'difal_sit', width: 13 }, { header: 'DIFAL estimado', key: 'difal', width: 13 },
  ];

  const ordenadas = entradas.map((e) => ({ e, n: e.xml ? lerNfe(e.xml) : null }))
    .sort((a, b) => String(a.n?.numero || a.e.numero || '').localeCompare(String(b.n?.numero || b.e.numero || ''), undefined, { numeric: true }));

  let totDifal = 0, totNotas = 0;
  for (const { e, n } of ordenadas) {
    if (!n) {
      const servico = /NFS-e/i.test(e.numero || '') || /<(Nfse|NFSe|CompNfse|DPS)\b/i.test(e.xml || '');
      wsN.addRow({ numero: e.numero, fornecedor: e.fornecedor, chave: e.chave, difal_sit: 'Não',
        obs: servico ? 'Nota de serviço (NFS-e): não tem DIFAL de ICMS.' : 'XML não disponível ou não é uma NF-e de produto.' });
      continue;
    }
    totNotas += n.v_nf;
    const ufDest = n.uf_destino || ufEmpresa;
    const interestadual = !!n.uf_origem && n.uf_origem !== ufDest;
    const interna = ALIQ_INTERNA[ufDest] ?? 18;
    let difalNota = 0, temSim = false, temVerificar = false;
    const motivos = new Set<string>();
    for (const it of n.itens) {
      const destino = classificar(n.chave, n.cnpj, it.codigo, it.indice);
      const valor = it.valor_prod + it.frete + it.seguro + it.outros - it.desconto + it.v_ipi;
      const inter = aliqInterestadual(n.uf_origem, ufDest, it.origem, it.p_icms);
      let sit = 'Não', difal = 0;
      if (!interestadual) { sit = 'Não'; motivos.add('compra dentro do mesmo estado'); }
      else if (destino === 'producao') { sit = 'Não'; motivos.add('insumo de produção'); }
      else {
        const icmsOrig = valor * inter / 100;
        const base = (valor - icmsOrig) / (1 - interna / 100);
        difal = Math.max(r2(base * interna / 100 - icmsOrig), 0);
        if (destino === '') { sit = 'Verificar'; temVerificar = true; motivos.add('item sem classificação (se for uso e consumo ou imobilizado, paga)'); }
        else { sit = 'Sim'; temSim = true; motivos.add(DESTINO_NOME[destino].toLowerCase()); }
      }
      if (sit === 'Sim') difalNota += difal;
      wsI.addRow({
        numero: n.numero, fornecedor: n.fornecedor, codigo: it.codigo, descricao: it.descricao, ncm: it.ncm, cfop: it.cfop, unidade: it.unidade,
        quantidade: it.quantidade, valor_unit: it.valor_unit, valor_prod: it.valor_prod, frete: it.frete, desconto: it.desconto,
        v_ipi: it.v_ipi, v_icms: it.v_icms, v_icms_st: it.v_icms_st, v_pis: it.v_pis, v_cofins: it.v_cofins,
        destino: DESTINO_NOME[destino], aliq_inter: interestadual ? inter : null, aliq_interna: interestadual ? interna : null,
        base_valor: r2(valor), difal_sit: sit, difal: sit === 'Não' ? 0 : difal,
      });
    }
    difalNota = r2(difalNota);
    totDifal += difalNota;
    const regime = ['1', '2', '4'].includes(n.crt) ? 'Simples Nacional' : n.crt === '3' ? 'Regime normal' : '';
    let obs = interestadual ? `Compra de ${n.uf_origem} para ${ufDest}: ${[...motivos].join('; ')}.` : 'Compra dentro do mesmo estado: não tem DIFAL.';
    if (interestadual && ['1', '2', '4'].includes(n.crt) && (temSim || temVerificar)) obs += ' Fornecedor do Simples: o ICMS de origem foi calculado pela alíquota interestadual (confirme a regra do seu estado com o contador).';
    wsN.addRow({
      numero: n.numero, serie: n.serie, emissao: n.emissao ? n.emissao.split('-').reverse().join('/') : '', fornecedor: n.fornecedor, cnpj: n.cnpj,
      regime, uf_origem: n.uf_origem, uf_destino: ufDest, qtd_itens: n.itens.length, qtd_total: r2(n.itens.reduce((a, i) => a + i.quantidade, 0)),
      v_prod: n.v_prod, v_frete: n.v_frete, v_seg: n.v_seg, v_outro: n.v_outro, v_desc: n.v_desc, v_ipi: n.v_ipi, v_icms: n.v_icms, v_st: n.v_st,
      v_pis: n.v_pis, v_cofins: n.v_cofins, v_nf: n.v_nf,
      difal_sit: temSim ? 'Sim' : temVerificar ? 'Verificar' : 'Não', difal: difalNota, obs, chave: n.chave || e.chave,
    });
  }
  const t = wsN.addRow({ fornecedor: 'TOTAL', v_nf: r2(totNotas), difal: r2(totDifal) });
  t.font = { bold: true };

  for (const ws of [wsN, wsI]) {
    const h = ws.getRow(1);
    h.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF374151' } };
    h.alignment = { vertical: 'middle', wrapText: true };
    h.height = 32;
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columns.length } };
    ws.columns.forEach((c: any) => {
      if (/^(v_|valor|frete|desconto|difal$|base_valor)/.test(String(c.key))) c.numFmt = moeda;
    });
    const col = ws.getColumn('difal_sit');
    col.eachCell((c, r) => {
      if (r === 1) return;
      const cor = c.value === 'Sim' ? 'FFFDE68A' : c.value === 'Verificar' ? 'FFFED7AA' : null;
      if (cor) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: cor } };
    });
  }

  wsA.getColumn(1).width = 110;
  [
    'COMO LER ESTA PLANILHA',
    '',
    'Aba "Notas": uma linha por nota fiscal de compra, com fornecedor, quantidades, valores e impostos destacados no XML.',
    'Aba "Itens": uma linha por produto de cada nota, com o uso do item no sistema e o cálculo do DIFAL.',
    '',
    'DIFAL (diferencial de alíquota de ICMS) — empresa do Simples Nacional comprando de outro estado:',
    '• Sim: o item foi lançado como Uso e consumo ou Ativo imobilizado. Paga DIFAL ao estado de destino.',
    '• Não: compra dentro do mesmo estado, insumo de produção (vira vaso) ou nota de serviço.',
    '• Verificar: item ainda não ligado a um insumo no sistema. Se for de uso e consumo ou imobilizado, paga o valor estimado.',
    '',
    'Cálculo usado ("base dupla", LC 190/2022):',
    '  base = (valor do item − ICMS interestadual) ÷ (1 − alíquota interna do destino)',
    '  DIFAL = base × alíquota interna − ICMS interestadual',
    '  Valor do item = produto + frete + seguro + outras despesas − desconto + IPI.',
    '  Alíquota interestadual: 4% (importado), 7% (Sul/Sudeste para Norte, Nordeste, Centro-Oeste e ES) ou 12% (demais casos).',
    '  Alíquota interna: a geral do estado em 2026, com o fundo de pobreza quando existe.',
    '',
    'Atenção: é uma estimativa. Alguns produtos têm alíquota interna própria, e alguns estados cobram antecipação do Simples',
    'também sobre insumos. Confirme os valores com o contador antes de pagar.',
  ].forEach((l, i) => { const c = wsA.getCell(i + 1, 1); c.value = l; if (i === 0) c.font = { bold: true, size: 13 }; });

  return Buffer.from(await wb.xlsx.writeBuffer());
}
