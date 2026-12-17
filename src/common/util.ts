import { HttpException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { z, ZodTypeAny } from 'zod';

export const TZ = 'America/Sao_Paulo';
export const TOL = 0.005;
export const DATA_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Erro HTTP com a mensagem que aparece para o usuário. */
export function erro(status: number, mensagem: string): HttpException {
  return new HttpException(mensagem, status);
}

export const novoId = (): string => randomUUID();

/** Data/hora atual em ISO (UTC), igual ao sistema antigo. */
export const agora = (): string => new Date().toISOString().replace('Z', '+00:00');

/** Data de hoje no fuso de Brasília (AAAA-MM-DD). */
export function hoje(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

/** Arredonda para n casas (padrão 2). */
export const round = (v: number, n = 2): number => {
  const f = 10 ** n;
  return Math.round((v + Number.EPSILON) * f) / f;
};

export const soma = (xs: number[]): number => xs.reduce((a, b) => a + (b || 0), 0);

/** Formata número como o Python fazia: até 4 casas, vírgula decimal. */
export function fmt(x: number): string {
  let s = x.toFixed(4);
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s.replace('.', ',');
}

// ---------- datas "puras" (sem fuso) ----------
export function parseData(iso: string): Date {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
export function isoData(d: Date): string {
  return d.toISOString().slice(0, 10);
}
export function somarDias(d: Date, n: number): Date {
  return new Date(d.getTime() + n * 86400000);
}
export function difDias(a: Date, b: Date): number {
  return Math.round((a.getTime() - b.getTime()) / 86400000);
}
export function somarMeses(ano: number, mes: number, n: number): [number, number] {
  const t = ano * 12 + (mes - 1) + n;
  return [Math.floor(t / 12), (t % 12) + 1];
}
export function diasNoMes(ano: number, mes: number): number {
  return new Date(Date.UTC(ano, mes, 0)).getUTCDate();
}
export function diaNoMes(ano: number, mes: number, dia: number): Date {
  return new Date(Date.UTC(ano, mes - 1, Math.min(dia, diasNoMes(ano, mes))));
}
export const pad2 = (n: number) => String(n).padStart(2, '0');
export const competencia = (ano: number, mes: number) => `${String(ano).padStart(4, '0')}-${pad2(mes)}`;

// ---------- validação dos dados recebidos ----------
export function validar<T extends ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) {
    throw new HttpException({ detail: r.error.issues.map((i) => ({ loc: i.path, msg: i.message })) }, 422);
  }
  return r.data;
}

export const zData = z.string().regex(DATA_RE);
export const zNum = z.coerce.number();

/** Código de erro do Prisma para registro duplicado. */
export const ehDuplicado = (e: any) => e?.code === 'P2002';

/** Aceita número ou texto numérico (como o sistema antigo aceitava). */
export const zn = <T extends ZodTypeAny>(inner: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() !== '' && !isNaN(Number(v)) ? Number(v) : v), inner);
