import ExcelJS from 'exceljs';
import JSZip from 'jszip';

const MOEDA = '#,##0.00;[Red]-#,##0.00';
const ESCURO: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F2937' } };
const CLARO: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
const LINHA: Partial<ExcelJS.Borders> = { bottom: { style: 'thin', color: { argb: 'FFE5E7EB' } } };
const TOPO: Partial<ExcelJS.Borders> = { top: { style: 'thin', color: { argb: 'FF1F2937' } } };

const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
const br = (iso?: string) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '—');
const dataExcel = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

function agoraBR(): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(new Date()).replace(',', '');
}

function cabecalho(ws: ExcelJS.Worksheet, titulo: string, inicio: string, fim: string, conta: string, ultimaCol: number) {
  ws.getCell('A1').value = titulo;
  ws.getCell('A1').font = { size: 14, bold: true, color: { argb: 'FF111827' } };
  ws.getCell('A2').value = `Período: ${br(inicio)} a ${br(fim)}   ·   Conta: ${conta}   ·   Gerado em ${agoraBR()}`;
  ws.getCell('A2').font = { size: 9, color: { argb: 'FF6B7280' } };
  ws.mergeCells(1, 1, 1, ultimaCol);
  ws.mergeCells(2, 1, 2, ultimaCol);
}

function titulos(ws: ExcelJS.Worksheet, row: number, nomes: string[]) {
  nomes.forEach((nome, i) => {
    const cel = ws.getCell(row, i + 1);
    cel.value = nome;
    cel.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cel.fill = ESCURO;
    cel.alignment = { vertical: 'middle', horizontal: nome.includes('(R$)') ? 'right' : 'left' };
  });
  ws.getRow(row).height = 20;
}

export async function gerarRelatorio(d: any): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Movimentação', {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    views: [{ state: 'frozen', ySplit: 4 }],
  });
  const cols = ['Data', 'Conta', 'Nº NF', 'Descrição', 'Documento', 'Classificação', 'Observação', 'PDFs anexos', 'Entrada (R$)', 'Saída (R$)', 'Saldo (R$)'];
  cabecalho(ws, 'Relatório de Movimentação Bancária', d.inicio, d.fim, d.contaNome, cols.length);
  titulos(ws, 4, cols);

  let r = 5;
  ws.getCell(r, 4).value = 'Saldo anterior';
  ws.getCell(r, 4).font = { italic: true, color: { argb: 'FF4B5563' } };
  ws.getCell(r, 11).value = r2(d.saldoAnterior);
  ws.getCell(r, 11).numFmt = MOEDA;
  for (let c = 1; c <= cols.length; c++) ws.getCell(r, c).fill = CLARO;
  let saldo = d.saldoAnterior;
  let ent = 0;
  let sai = 0;
  for (const ln of d.linhas) {
    r++;
    const v = ln.valor;
    saldo += v;
    if (v > 0) ent += v;
    if (v < 0) sai += -v;
    const valores = [dataExcel(ln.data), ln.conta, ln.notas, ln.descricao, ln.documento, ln.classificacao, ln.observacao || null,
      ln.anexos ? ln.anexos : null, v > 0 ? v : null, v < 0 ? -v : null, r2(saldo)];
    valores.forEach((val, i) => {
      const cel = ws.getCell(r, i + 1);
      cel.value = val as any; // textos entram sempre como texto (nunca viram fórmula)
      cel.border = LINHA;
      cel.font = { size: 10 };
    });
    ws.getCell(r, 1).numFmt = 'DD/MM/YYYY';
    ws.getCell(r, 7).alignment = { wrapText: true, vertical: 'top' };
    ws.getCell(r, 8).alignment = { horizontal: 'center' };
    for (const c of [9, 10, 11]) ws.getCell(r, c).numFmt = MOEDA;
    if (ln.classificacao === 'Sem classificação') ws.getCell(r, 6).font = { size: 10, color: { argb: 'FFB45309' } };
  }
  r++;
  ws.getCell(r, 4).value = 'Totais do período';
  for (const [c, val] of [[9, ent], [10, sai], [11, saldo]] as [number, number][]) {
    ws.getCell(r, c).value = r2(val);
    ws.getCell(r, c).numFmt = MOEDA;
  }
  for (let c = 1; c <= cols.length; c++) {
    ws.getCell(r, c).font = { bold: true, size: 10 };
    ws.getCell(r, c).border = TOPO;
  }
  [12, 20, 14, 46, 14, 28, 40, 11, 15, 15, 16].forEach((w, i) => (ws.getColumn(i + 1).width = w));
  ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: Math.max(r - 1, 5), column: cols.length } };

  const rs = wb.addWorksheet('Resumo');
  cabecalho(rs, 'Resumo do Período', d.inicio, d.fim, d.contaNome, 5);
  titulos(rs, 4, ['Conta', 'Saldo anterior (R$)', 'Entradas (R$)', 'Saídas (R$)', 'Saldo final (R$)']);
  r = 4;
  for (const c of d.contas) {
    r++;
    [c.nome, c.anterior, c.entradas, c.saidas, c.final].forEach((val, i) => {
      const cel = rs.getCell(r, i + 1);
      cel.value = i > 0 ? r2(val) : val;
      cel.border = LINHA;
      if (i > 0) cel.numFmt = MOEDA;
    });
  }
  r++;
  const tot = ['anterior', 'entradas', 'saidas', 'final'].map((k) => d.contas.reduce((a: number, c: any) => a + c[k], 0));
  rs.getCell(r, 1).value = 'Total';
  tot.forEach((val, i) => {
    rs.getCell(r, i + 2).value = r2(val);
    rs.getCell(r, i + 2).numFmt = MOEDA;
  });
  for (let i = 1; i <= 5; i++) {
    rs.getCell(r, i).font = { bold: true };
    rs.getCell(r, i).border = TOPO;
  }
  r += 3;
  titulos(rs, r, ['Classificação', 'Lançamentos', 'Entradas (R$)', 'Saídas (R$)', 'Líquido (R$)']);
  const ordenadas = Object.entries<any>(d.classes).sort((a, b) => b[1].saidas + b[1].entradas - (a[1].saidas + a[1].entradas));
  for (const [nome, x] of ordenadas) {
    r++;
    [nome, x.qtd, x.entradas, x.saidas, x.entradas - x.saidas].forEach((val, i) => {
      const cel = rs.getCell(r, i + 1);
      cel.value = i > 1 ? r2(val as number) : val;
      cel.border = LINHA;
      if (i > 1) cel.numFmt = MOEDA;
    });
  }
  [34, 18, 16, 16, 16].forEach((w, i) => (rs.getColumn(i + 1).width = w));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const TIPO_NOME: Record<string, string> = {
  boleto: 'Boleto', guia: 'Guia', comprovante: 'Comprovante', recibo: 'Recibo', nota: 'Nota fiscal', fatura: 'Fatura', outro: 'Outro',
};
const limpo = (t: string) => String(t || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
const valorTxt = (v: number) => `R$ ${Math.abs(v).toFixed(2).replace('.', ',')}`;

export async function gerarZip(nome: string, xlsx: Buffer, notas: any[], xmls: Record<string, string>,
  anexos: any[] = [], lancPorId: Record<string, any> = {}, resumoNotas?: Buffer): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(`${nome}.xlsx`, xlsx);
  const usadas = new Set<string>();
  const faltando: string[] = [];
  const ordenadas = [...notas].sort((a, b) => (a.numero || '').localeCompare(b.numero || '', undefined, { numeric: true }) || (a.fornecedor || '').localeCompare(b.fornecedor || ''));
  for (const n of ordenadas) {
    const numero = n.numero || 's-n';
    const rotulo = `NF. ${numero}` + (n.fornecedor ? ` - ${n.fornecedor}` : '');
    const xml = xmls[n.chave_acesso];
    if (!xml) {
      faltando.push(`${rotulo} - chave ${n.chave_acesso}`);
      continue;
    }
    // todos os XML numa pasta só, com o nome "NF. número - Fornecedor.xml"
    let arq = limpo(rotulo).slice(0, 150);
    if (usadas.has(arq.toLowerCase())) arq = `${arq} (${String(n.chave_acesso || '').slice(-6)})`;
    usadas.add(arq.toLowerCase());
    zip.file(`Notas fiscais/${arq}.xml`, xml);
  }
  if (resumoNotas) zip.file('Notas fiscais/Resumo das notas.xlsx', resumoNotas);
  if (faltando.length) {
    zip.file('Notas fiscais/NOTAS SEM XML.txt',
      'Estas notas foram importadas antes de o app guardar o XML.\r\n' +
      'Para incluí-las, carregue o XML novamente em Importar XML e gere o relatório de novo.\r\n\r\n' + faltando.join('\r\n'));
  }
  // comprovantes, boletos, guias e faturas anexados aos lançamentos (e às contas a pagar ligadas a eles)
  const usadosPdf = new Set<string>();
  for (const a of anexos) {
    const l = lancPorId[a.lancamento_id];
    if (!l) continue;
    const pasta = `${l.data} - ${limpo(l.descricao).slice(0, 70)} - ${valorTxt(l.valor)}`.trim();
    let arq = `${TIPO_NOME[a.tipo] || 'Outro'} - ${limpo(a.nome)}`;
    if (!arq.toLowerCase().endsWith('.pdf')) arq += '.pdf';
    let caminho = `Comprovantes e boletos/${pasta}/${arq}`;
    for (let n = 2; usadosPdf.has(caminho.toLowerCase()); n++) caminho = `Comprovantes e boletos/${pasta}/${arq.replace(/\.pdf$/i, '')} (${n}).pdf`;
    usadosPdf.add(caminho.toLowerCase());
    zip.file(caminho, a.conteudo);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
