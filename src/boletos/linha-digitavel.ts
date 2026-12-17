/**
 * Leitura de boletos pela linha digitável (47 dígitos) ou código de barras (44 dígitos).
 * Do código saem: banco, valor e vencimento. Não precisa de internet.
 */
export const BANCOS: Record<string, string> = {
  '001': 'Banco do Brasil', '033': 'Santander', '041': 'Banrisul', '070': 'BRB', '077': 'Inter', '104': 'Caixa',
  '208': 'BTG Pactual', '212': 'Banco Original', '237': 'Bradesco', '260': 'Nubank', '290': 'PagSeguro', '323': 'Mercado Pago',
  '336': 'C6 Bank', '341': 'Itaú', '389': 'Mercantil', '422': 'Safra', '633': 'Rendimento', '655': 'Votorantim', '745': 'Citibank',
  '748': 'Sicredi', '756': 'Sicoob', '197': 'Stone', '380': 'PicPay', '403': 'Cora', '461': 'Asaas', '536': 'Neon', '084': 'Uniprime',
  '274': 'Grafeno', '301': 'BPP / Dock', '348': 'XP', '364': 'Efí (Gerencianet)', '450': 'Fitbank', '542': 'Cloudwalk',
};

export const soDigitos = (s: string) => String(s || '').replace(/\D/g, '');

function mod10(num: string): number {
  let soma = 0, peso = 2;
  for (let i = num.length - 1; i >= 0; i--) {
    let p = Number(num[i]) * peso;
    if (p > 9) p = Math.floor(p / 10) + (p % 10);
    soma += p;
    peso = peso === 2 ? 1 : 2;
  }
  const r = soma % 10;
  return r === 0 ? 0 : 10 - r;
}

function mod11Barras(num: string): number {
  let soma = 0, peso = 2;
  for (let i = num.length - 1; i >= 0; i--) {
    soma += Number(num[i]) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  const r = 11 - (soma % 11);
  return r === 0 || r === 10 || r === 11 ? 1 : r;
}

/** Fator de vencimento -> data. Em 22/02/2025 o fator voltou para 1000; escolhemos a data mais próxima de hoje. */
function fatorParaData(fator: number, ref = new Date()): string | null {
  if (!fator) return null;
  const base1 = Date.UTC(1997, 9, 7);
  const base2 = Date.UTC(2025, 1, 22) - 1000 * 86400000;
  const cands = [base1 + fator * 86400000, base2 + fator * 86400000];
  const alvo = ref.getTime();
  const melhor = cands.reduce((a, b) => (Math.abs(b - alvo) < Math.abs(a - alvo) ? b : a));
  return new Date(melhor).toISOString().slice(0, 10);
}

export interface BoletoLido {
  linha: string; // 47 dígitos
  barras: string; // 44 dígitos
  banco_codigo: string;
  banco: string;
  valor: number;
  vencimento: string | null;
  valido: boolean;
}

export function barrasParaLinha(b: string): string {
  const c1 = b.slice(0, 4) + b.slice(19, 24);
  const c2 = b.slice(24, 34);
  const c3 = b.slice(34, 44);
  return c1 + mod10(c1) + c2 + mod10(c2) + c3 + mod10(c3) + b[4] + b.slice(5, 19);
}

/** Aceita linha digitável (47) ou código de barras (44) de boleto bancário. Retorna null se não for um boleto bancário. */
export function lerBoleto(texto: string): BoletoLido | null {
  const d = soDigitos(texto);
  let barras: string;
  let linha: string;
  if (d.length === 47) {
    linha = d;
    barras = d.slice(0, 4) + d[32] + d.slice(33, 47) + d.slice(4, 9) + d.slice(10, 20) + d.slice(21, 31);
  } else if (d.length === 44 && d[0] !== '8') {
    barras = d;
    linha = barrasParaLinha(d);
  } else return null;
  const valido = mod11Barras(barras.slice(0, 4) + barras.slice(5)) === Number(barras[4]);
  const banco_codigo = barras.slice(0, 3);
  return {
    linha, barras, banco_codigo, banco: BANCOS[banco_codigo] || `Banco ${banco_codigo}`,
    valor: Number(barras.slice(9, 19)) / 100,
    vencimento: fatorParaData(Number(barras.slice(5, 9))),
    valido,
  };
}

/** Encontra todas as linhas digitáveis dentro de um texto qualquer (copiado do internet banking, CSV etc.). */
export function acharLinhas(texto: string): string[] {
  const achados = new Set<string>();
  const re = /(\d{5}[.\s]?\d{5}[\s.]+\d{5}[.\s]?\d{6}[\s.]+\d{5}[.\s]?\d{6}[\s.]+\d[\s.]+\d{14})|(\b\d{47}\b)/g;
  for (const m of String(texto || '').matchAll(re)) {
    const d = soDigitos(m[0]);
    if (d.length === 47) achados.add(d);
  }
  return [...achados];
}

export const formatarLinha = (l: string) =>
  l.length === 47 ? `${l.slice(0, 5)}.${l.slice(5, 10)} ${l.slice(10, 15)}.${l.slice(15, 21)} ${l.slice(21, 26)}.${l.slice(26, 32)} ${l[32]} ${l.slice(33)}` : l;
