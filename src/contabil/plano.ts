/**
 * Plano de contas da Forma Home — estrutura da ITG 1000 (Modelo Contábil para ME/EPP), alinhada ao
 * CPC 26 (apresentação), CPC 47 (receita), CPC 16 (estoques), CPC 27 (imobilizado), CPC 04 (intangível),
 * CPC 03 (caixa e equivalentes) e às regras do Simples Nacional (LC 123/2006, Anexo II – indústria).
 *
 * natureza: D = saldo devedor normal, C = saldo credor normal.
 * grupo: usado no balancete (A ativo, P passivo, PL patrimônio líquido, R resultado).
 * dre: linha do DRE onde a conta entra.
 */
export type Conta = { codigo: string; nome: string; natureza: 'D' | 'C'; grupo: 'A' | 'P' | 'PL' | 'R'; dre?: string; sintetica?: boolean };

export const SINTETICAS: Conta[] = [
  { codigo: '1', nome: 'ATIVO', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.1', nome: 'Ativo Circulante', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.1.1', nome: 'Caixa e equivalentes de caixa', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.1.1.01', nome: 'Bancos conta movimento', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.1.1.02', nome: 'Aplicações financeiras de liquidez imediata', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.1.2', nome: 'Clientes', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.1.2.01', nome: 'Marketplaces e clientes a receber', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.1.3', nome: 'Estoques', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.1.4', nome: 'Outros créditos', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.2', nome: 'Ativo Não Circulante', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.2.3', nome: 'Imobilizado', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '1.2.4', nome: 'Intangível', natureza: 'D', grupo: 'A', sintetica: true },
  { codigo: '2', nome: 'PASSIVO', natureza: 'C', grupo: 'P', sintetica: true },
  { codigo: '2.1', nome: 'Passivo Circulante', natureza: 'C', grupo: 'P', sintetica: true },
  { codigo: '2.1.1', nome: 'Fornecedores', natureza: 'C', grupo: 'P', sintetica: true },
  { codigo: '2.1.2', nome: 'Obrigações tributárias', natureza: 'C', grupo: 'P', sintetica: true },
  { codigo: '2.1.3', nome: 'Outras obrigações', natureza: 'C', grupo: 'P', sintetica: true },
  { codigo: '3', nome: 'PATRIMÔNIO LÍQUIDO', natureza: 'C', grupo: 'PL', sintetica: true },
  { codigo: '3.1', nome: 'Capital social', natureza: 'C', grupo: 'PL', sintetica: true },
  { codigo: '3.2', nome: 'Ajustes e saldos de abertura', natureza: 'C', grupo: 'PL', sintetica: true },
  { codigo: '3.3', nome: 'Lucros ou prejuízos acumulados', natureza: 'C', grupo: 'PL', sintetica: true },
  { codigo: '4', nome: 'RECEITAS', natureza: 'C', grupo: 'R', sintetica: true },
  { codigo: '4.1', nome: 'Receita bruta de vendas', natureza: 'C', grupo: 'R', sintetica: true },
  { codigo: '4.2', nome: '(−) Deduções da receita bruta', natureza: 'D', grupo: 'R', sintetica: true },
  { codigo: '5', nome: 'CUSTOS', natureza: 'D', grupo: 'R', sintetica: true },
  { codigo: '5.1', nome: 'Custo dos produtos vendidos', natureza: 'D', grupo: 'R', sintetica: true },
  { codigo: '6', nome: 'DESPESAS OPERACIONAIS', natureza: 'D', grupo: 'R', sintetica: true },
  { codigo: '6.1', nome: 'Despesas com vendas', natureza: 'D', grupo: 'R', sintetica: true },
  { codigo: '6.2', nome: 'Despesas administrativas', natureza: 'D', grupo: 'R', sintetica: true },
  { codigo: '6.3', nome: 'Despesas tributárias', natureza: 'D', grupo: 'R', sintetica: true },
  { codigo: '6.4', nome: 'Depreciação e amortização', natureza: 'D', grupo: 'R', sintetica: true },
  { codigo: '7', nome: 'RESULTADO FINANCEIRO', natureza: 'C', grupo: 'R', sintetica: true },
  { codigo: '8', nome: 'OUTRAS RECEITAS E DESPESAS', natureza: 'C', grupo: 'R', sintetica: true },
];

export const ANALITICAS: Conta[] = [
  { codigo: '1.1.3.01', nome: 'Estoque de matérias-primas e insumos', natureza: 'D', grupo: 'A' },
  { codigo: '1.1.4.01', nome: 'Adiantamentos a fornecedores', natureza: 'D', grupo: 'A' },
  { codigo: '1.1.4.02', nome: 'Transferências entre contas em trânsito', natureza: 'D', grupo: 'A' },
  { codigo: '1.1.4.03', nome: 'Créditos com fornecedores (devoluções)', natureza: 'D', grupo: 'A' },
  { codigo: '1.1.4.99', nome: 'Lançamentos bancários a classificar', natureza: 'D', grupo: 'A' },
  { codigo: '1.2.3.01', nome: 'Máquinas e equipamentos', natureza: 'D', grupo: 'A' },
  { codigo: '1.2.3.02', nome: 'Móveis e utensílios', natureza: 'D', grupo: 'A' },
  { codigo: '1.2.3.03', nome: 'Computadores e periféricos', natureza: 'D', grupo: 'A' },
  { codigo: '1.2.3.04', nome: 'Veículos', natureza: 'D', grupo: 'A' },
  { codigo: '1.2.3.05', nome: 'Instalações e benfeitorias', natureza: 'D', grupo: 'A' },
  { codigo: '1.2.3.06', nome: 'Ferramentas', natureza: 'D', grupo: 'A' },
  { codigo: '1.2.3.91', nome: '(−) Depreciação acumulada', natureza: 'C', grupo: 'A' },
  { codigo: '1.2.4.01', nome: 'Marcas e patentes', natureza: 'D', grupo: 'A' },
  { codigo: '2.1.1.01', nome: 'Fornecedores a pagar', natureza: 'C', grupo: 'P' },
  { codigo: '2.1.2.01', nome: 'Simples Nacional a recolher', natureza: 'C', grupo: 'P' },
  { codigo: '2.1.2.02', nome: 'INSS a recolher', natureza: 'C', grupo: 'P' },
  { codigo: '2.1.3.01', nome: 'Cartões de crédito a pagar', natureza: 'C', grupo: 'P' },
  { codigo: '2.1.3.02', nome: 'Obrigações com sócios', natureza: 'C', grupo: 'P' },
  { codigo: '3.1.01', nome: 'Capital social subscrito e integralizado', natureza: 'C', grupo: 'PL' },
  { codigo: '3.2.01', nome: 'Ajustes de saldos de abertura', natureza: 'C', grupo: 'PL' },
  { codigo: '3.3.01', nome: 'Lucros ou prejuízos acumulados', natureza: 'C', grupo: 'PL' },
  { codigo: '3.3.02', nome: '(−) Lucros distribuídos', natureza: 'D', grupo: 'PL' },
  { codigo: '4.1.02', nome: 'Receita de vendas sem nota fiscal', natureza: 'C', grupo: 'R', dre: 'receita' },
  { codigo: '4.2.01', nome: '(−) Devoluções de vendas', natureza: 'D', grupo: 'R', dre: 'deducao' },
  { codigo: '4.2.02', nome: '(−) Simples Nacional sobre vendas (DAS)', natureza: 'D', grupo: 'R', dre: 'deducao' },
  { codigo: '5.1.01', nome: 'Insumos e matérias-primas consumidos', natureza: 'D', grupo: 'R', dre: 'custo' },
  { codigo: '5.1.02', nome: 'Mão de obra de produção (montagem e corte)', natureza: 'D', grupo: 'R', dre: 'custo' },
  { codigo: '5.1.03', nome: 'Manutenção e peças de máquinas', natureza: 'D', grupo: 'R', dre: 'custo' },
  { codigo: '6.1.01', nome: 'Comissões e tarifas de marketplaces', natureza: 'D', grupo: 'R', dre: 'vendas' },
  { codigo: '6.1.02', nome: 'Publicidade e propaganda (ADS)', natureza: 'D', grupo: 'R', dre: 'vendas' },
  { codigo: '6.1.03', nome: 'Fretes e correios sobre vendas', natureza: 'D', grupo: 'R', dre: 'vendas' },
  { codigo: '6.1.04', nome: 'Amostras, afiliados e brindes', natureza: 'D', grupo: 'R', dre: 'vendas' },
  { codigo: '6.1.05', nome: 'Feiras e eventos', natureza: 'D', grupo: 'R', dre: 'vendas' },
  { codigo: '6.1.06', nome: 'Assessoria e consultoria de vendas', natureza: 'D', grupo: 'R', dre: 'vendas' },
  { codigo: '6.2.01', nome: 'Aluguel', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.02', nome: 'Energia elétrica', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.03', nome: 'Honorários contábeis', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.04', nome: 'Softwares e informática', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.05', nome: 'Material de uso e consumo', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.06', nome: 'Alimentação', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.07', nome: 'Combustível e transporte', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.08', nome: 'Móveis e utensílios de pequeno valor', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.09', nome: 'Pró-labore e INSS', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.10', nome: 'Despesas pagas com cartão de crédito (a detalhar)', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.2.99', nome: 'Outras despesas administrativas', natureza: 'D', grupo: 'R', dre: 'administrativas' },
  { codigo: '6.3.01', nome: 'Impostos e taxas (DIFAL e outros)', natureza: 'D', grupo: 'R', dre: 'tributarias' },
  { codigo: '6.4.01', nome: 'Depreciação do imobilizado', natureza: 'D', grupo: 'R', dre: 'depreciacao' },
  { codigo: '7.1.01', nome: 'Rendimentos de aplicações financeiras', natureza: 'C', grupo: 'R', dre: 'rec_financeira' },
  { codigo: '7.2.01', nome: 'IOF, IRRF e tarifas bancárias', natureza: 'D', grupo: 'R', dre: 'desp_financeira' },
  { codigo: '8.1.01', nome: 'Outras receitas e recuperações', natureza: 'C', grupo: 'R', dre: 'outras' },
  { codigo: '8.1.02', nome: 'Ganho na venda de imobilizado', natureza: 'C', grupo: 'R', dre: 'outras' },
  { codigo: '8.2.01', nome: 'Perdas e ajustes de estoque', natureza: 'D', grupo: 'R', dre: 'outras' },
  { codigo: '8.2.02', nome: 'Baixa de imobilizado (valor contábil)', natureza: 'D', grupo: 'R', dre: 'outras' },
];

/** Conta sugerida para cada categoria do financeiro (o usuário pode trocar na tela Plano de contas). */
const REGRAS: [RegExp, string][] = [
  [/transfer[eê]ncia entre contas|aplica[cç][aã]o financeira|resgate|vr\.? ?ref/i, '1.1.4.02'],
  [/receita de venda.*(s\/ ?nf|sem nota)/i, '4.1.02'],
  [/receita de venda|repasse/i, 'CLIENTES'],
  [/estoque de mercadoria|mat[eé]ria.?prima|insumo|frete sobre compra/i, '1.1.3.01'],
  [/montagem|m[aã]o de obra|servi[cç]os prestados|corte de isopor/i, '5.1.02'],
  [/rendimento/i, '7.1.01'],
  [/\bdas\b|simples nacional/i, '2.1.2.01'],
  [/inss|pr[oó].?labore/i, '6.2.09'],
  [/\biof\b|irrf|tarifa banc/i, '7.2.01'],
  [/difal|icms|impostos? e taxas|taxa/i, '6.3.01'],
  [/cart[aã]o de cr[eé]dito/i, '6.2.10'],
  [/distribui[cç][aã]o de lucro/i, '3.3.02'],
  [/marca|inpi|patente/i, '1.2.4.01'],
  [/investimento|m[aá]quinas e equipamentos|imobilizado|impressora 3d/i, '1.2.3.01'],
  [/pe[cç]as|manuten[cç][aã]o|reposi[cç]/i, '5.1.03'],
  [/publicidade|\bads\b|marketing|an[uú]ncio|propaganda/i, '6.1.02'],
  [/frete|correio|envio/i, '6.1.03'],
  [/amostra|afiliad|brinde/i, '6.1.04'],
  [/feira|evento/i, '6.1.05'],
  [/assessoria|consultoria/i, '6.1.06'],
  [/aluguel/i, '6.2.01'],
  [/energia/i, '6.2.02'],
  [/honor[aá]rio|contabil|cont[aá]bil/i, '6.2.03'],
  [/software|informa/i, '6.2.04'],
  [/material de consumo|uso e consumo|limpeza|escrit[oó]rio/i, '6.2.05'],
  [/alimenta/i, '6.2.06'],
  [/combust|transporte|uber|estacionamento|ped[aá]gio/i, '6.2.07'],
  [/m[oó]veis/i, '6.2.08'],
  [/adiantamento/i, '1.1.4.01'],
  [/devolu[cç]/i, '8.1.01'],
];

export function sugerirConta(nome: string, sistema?: string | null): string {
  if (sistema === 'frete_compra') return '1.1.3.01';
  if (sistema === 'mao_de_obra' || sistema === 'corte_isopor') return '5.1.02';
  for (const [re, conta] of REGRAS) if (re.test(nome || '')) return conta;
  return '6.2.99';
}

/** Canal (CNPJ do intermediador) pelo nome da categoria de receita. */
export function canalDaCategoria(nome: string): string | null {
  const n = (nome || '').toLowerCase();
  if (/mercado ?livre|\bml\b/.test(n)) return '03007331000141';
  if (/shopee/.test(n)) return '35635824000112';
  if (/tik ?tok/.test(n)) return '27415911000136';
  return null;
}

/** Tabela do Anexo II (indústria) da LC 123/2006, vigente desde 2018: [limite RBT12, alíquota nominal, parcela a deduzir]. */
export const ANEXO_II: [number, number, number][] = [
  [180000, 0.045, 0],
  [360000, 0.078, 5940],
  [720000, 0.10, 13860],
  [1800000, 0.112, 22500],
  [3600000, 0.147, 85500],
  [4800000, 0.30, 720000],
];

export function aliquotaEfetiva(rbt12: number): { faixa: number; nominal: number; deduzir: number; efetiva: number } {
  const i = Math.max(0, ANEXO_II.findIndex(([lim]) => rbt12 <= lim));
  const idx = i === -1 ? ANEXO_II.length - 1 : i;
  const [, nominal, deduzir] = ANEXO_II[rbt12 > ANEXO_II[5][0] ? 5 : idx];
  const efetiva = rbt12 > 0 ? Math.max(0, (rbt12 * nominal - deduzir) / rbt12) : nominal;
  return { faixa: (rbt12 > ANEXO_II[5][0] ? 5 : idx) + 1, nominal, deduzir, efetiva };
}

export const VIDA_UTIL: Record<string, number> = { '1.2.3.01': 10, '1.2.3.02': 10, '1.2.3.03': 5, '1.2.3.04': 5, '1.2.3.05': 10, '1.2.3.06': 5 }; // anos (IN RFB 1.700/2017, Anexo III)
export const RE_IMOBILIZADO = /^1\.2\.3\.0\d$/;
