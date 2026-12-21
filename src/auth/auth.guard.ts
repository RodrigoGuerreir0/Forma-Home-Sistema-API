import { CanActivate, ExecutionContext, Injectable, RequestMethod, SetMetadata } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../prisma.service';
import { erro } from '../common/util';
import { idDoToken } from './senha';
import { acessoDoUsuario, rotaLiberada } from './permissoes';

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

/** "GET /api/fin/cartoes/:id/extrato": a rota como está declarada no controller (não o endereço pedido). */
export function chaveDaRota(ctx: ExecutionContext): string {
  const junta = (p: any) => (Array.isArray(p) ? p[0] : p) || '';
  const caminho = ('/' + [junta(Reflect.getMetadata(PATH_METADATA, ctx.getClass())), junta(Reflect.getMetadata(PATH_METADATA, ctx.getHandler()))]
    .filter((x) => x && x !== '/').join('/')).replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
  const metodo = RequestMethod[Reflect.getMetadata(METHOD_METADATA, ctx.getHandler()) ?? RequestMethod.GET];
  return `${metodo} ${caminho}`;
}

/**
 * Exige login em toda a API. A sessão vem do cookie httpOnly "fh_sessao".
 * Deixa o usuário em req.usuario = { id, nome, email, papel, permissoes (abas que vê), edicao (abas que edita) }.
 * Fora o administrador, só passa quem tem uma das abas que a tabela ROTAS (permissoes.ts) liga à rota:
 * para consultar (GET) basta ver a aba; para alterar (POST, PUT, PATCH, DELETE) é preciso poder editá-la.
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
    const acesso = acessoDoUsuario(u);
    req.usuario = { id: u.id, nome: u.nome, email: u.email, papel: u.papel, permissoes: acesso.ver, edicao: acesso.editar };
    req.sessaoId = sessao.id;
    if (this.reflector.getAllAndOverride<boolean>('soAdmin', alvo) && u.papel !== 'admin') {
      throw erro(403, 'Só administradores podem fazer isso.');
    }
    if (u.papel === 'admin') return true;
    // usuário comum: a permissão é conferida a cada pedido, então mudar o acesso vale na hora
    const rota = chaveDaRota(ctx);
    if (!rotaLiberada(rota, acesso)) {
      // vê a aba mas não pode editar: avisa que o acesso é só de consulta
      if (!rota.startsWith('GET ') && rotaLiberada('GET' + rota.slice(rota.indexOf(' ')), { ver: acesso.ver, editar: acesso.ver })) {
        throw erro(403, 'Seu acesso a esta área é só para visualizar. Peça a um administrador para liberar a edição.');
      }
      throw erro(403, 'Você não tem acesso a esta área.');
    }
    return true;
  }
}
