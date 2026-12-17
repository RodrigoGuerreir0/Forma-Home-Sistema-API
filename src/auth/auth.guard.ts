import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../prisma.service';
import { erro } from '../common/util';
import { idDoToken } from './senha';

export const COOKIE = 'fh_sessao';
export const DIAS_SESSAO = 30;

/** Rota liberada sem login (ex.: tela de login, saúde da API, conectores com token próprio). */
export const Publico = () => SetMetadata('publico', true);
/** Rota só para administradores. */
export const SoAdmin = () => SetMetadata('soAdmin', true);

/** Lê um cookie do cabeçalho (sem depender de cookie-parser). */
export function lerCookie(req: any, nome: string): string | null {
  const bruto: string = req.headers?.cookie || '';
  for (const parte of bruto.split(';')) {
    const i = parte.indexOf('=');
    if (i > 0 && parte.slice(0, i).trim() === nome) return decodeURIComponent(parte.slice(i + 1).trim());
  }
  return null;
}

/**
 * Exige login em toda a API. A sessão vem do cookie httpOnly "fh_sessao".
 * Deixa o usuário em req.usuario = { id, nome, email, papel }.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const alvo = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>('publico', alvo)) return true;
    const req = ctx.switchToHttp().getRequest();
    const token = lerCookie(req, COOKIE);
    if (!token) throw erro(401, 'Faça login para continuar.');
    const db: any = this.prisma;
    const sessao = await db.sessao.findUnique({ where: { id: idDoToken(token) } });
    if (!sessao || sessao.expira_em < new Date().toISOString()) throw erro(401, 'Sua sessão expirou. Entre de novo.');
    const u = await db.usuario.findUnique({ where: { id: sessao.usuario_id } });
    if (!u) throw erro(401, 'Usuário não encontrado. Entre de novo.');
    req.usuario = { id: u.id, nome: u.nome, email: u.email, papel: u.papel };
    req.sessaoId = sessao.id;
    if (this.reflector.getAllAndOverride<boolean>('soAdmin', alvo) && u.papel !== 'admin') {
      throw erro(403, 'Só administradores podem fazer isso.');
    }
    return true;
  }
}
