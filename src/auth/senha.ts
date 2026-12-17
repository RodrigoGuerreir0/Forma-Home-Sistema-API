import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'crypto';
import { promisify } from 'util';

const scrypt = promisify(scryptCb) as (senha: string, sal: Buffer, tamanho: number) => Promise<Buffer>;

/** Gera o hash da senha (scrypt com sal aleatório). Formato: scrypt$<sal hex>$<hash hex>. */
export async function gerarHash(senha: string): Promise<string> {
  const sal = randomBytes(16);
  const h = await scrypt(senha, sal, 64);
  return `scrypt$${sal.toString('hex')}$${h.toString('hex')}`;
}

/** Confere a senha com o hash guardado, em tempo constante. */
export async function conferirSenha(senha: string, guardado: string): Promise<boolean> {
  const [alg, salHex, hashHex] = (guardado || '').split('$');
  if (alg !== 'scrypt' || !salHex || !hashHex) return false;
  const esperado = Buffer.from(hashHex, 'hex');
  const h = await scrypt(senha, Buffer.from(salHex, 'hex'), esperado.length);
  return h.length === esperado.length && timingSafeEqual(h, esperado);
}

/** Token de sessão aleatório (vai no cookie) e o id dele no banco (SHA-256, para o token não ficar guardado). */
export function novoToken(): { token: string; id: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, id: idDoToken(token) };
}
export const idDoToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Regras mínimas de senha. Devolve a mensagem de erro, ou null se estiver ok. */
export function problemaNaSenha(senha: string): string | null {
  if (senha.length < 8) return 'A senha precisa ter pelo menos 8 caracteres.';
  if (senha.length > 200) return 'Senha longa demais.';
  if (!/[a-zA-Z]/.test(senha) || !/\d/.test(senha)) return 'Use letras e números na senha.';
  return null;
}
