import { createHash } from 'crypto';

const semAcento = (t: string) => (t || '').normalize('NFKD').replace(/[^\x00-\x7F]/g, '');

/** Texto simplificado (sem números, acentos e pontuação) para comparar descrições. */
export function normalizar(texto: string): string {
  let s = semAcento(texto).toLowerCase();
  s = s.replace(/[\d/.\-:*#]+/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/** Descrição completa; só ignora maiúsculas, acentos e espaços. */
export function chaveExata(texto: string): string {
  return semAcento(texto).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 500);
}

export const sinal = (valor: number) => (valor > 0 ? 'entrada' : 'saida');

export const RE_APLICACAO =
  /\b(aplic|aplicacao|aplicacoes|apl|resgate|resgates|resg|res aut|res aplic|rende facil|invest ?facil|investfacil|cdb|rdb|lci|lca|contamax|poupanca|caixinha)\b/;

export function tipoConta(c: any): string {
  return c?.tipo || (/aplica|invest/.test(normalizar(c?.nome || '')) ? 'aplicacao' : 'corrente');
}

/** Identificador de cada linha do extrato para não importar a mesma linha duas vezes. */
export function hashes(linhas: { data: string; valor: number; descricao: string }[]): string[] {
  const vistos: Record<string, number> = {};
  return linhas.map((ln) => {
    const desc = semAcento(ln.descricao || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const base = `${ln.data}|${Math.round(ln.valor * 100)}|${desc}`;
    vistos[base] = (vistos[base] || 0) + 1;
    return createHash('sha256').update(`${base}|${vistos[base]}`).digest('hex');
  });
}
