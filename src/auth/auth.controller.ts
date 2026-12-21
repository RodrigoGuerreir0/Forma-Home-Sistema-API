import { Body, Controller, Delete, Get, Param, Post, Put, Req, Res } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { agora, ehDuplicado, erro, novoId, validar } from '../common/util';
import { COOKIE, DIAS_SESSAO, Publico, SoAdmin } from './auth.guard';
import { acessoDoUsuario, CHAVES, gravarAcesso } from './permissoes';
import { conferirSenha, gerarHash, novoToken, problemaNaSenha } from './senha';

const LoginIn = z.object({ email: z.string().trim().toLowerCase().max(190), senha: z.string().max(200) });
const UsuarioIn = z.object({
  nome: z.string().trim().min(1, 'Informe o nome.').max(120),
  email: z.string().trim().toLowerCase().email('E-mail inválido.').max(190),
  senha: z.string().max(200).optional().default(''),
  papel: z.enum(['admin', 'usuario']).optional().default('usuario'),
  // abas que o usuário pode ver e, dentre elas, as que pode editar (ignorado para administrador, que tem tudo).
  // Aba em 'edicao' vale como vista mesmo que falte em 'permissoes'.
  permissoes: z.array(z.enum(CHAVES)).max(CHAVES.length).optional().default([]),
  edicao: z.array(z.enum(CHAVES)).max(CHAVES.length).optional().default([]),
});

// Trava simples contra chute de senha: 5 erros em 15 min bloqueiam aquele e-mail por 15 min.
const JANELA_MS = 15 * 60 * 1000;
const tentativas = new Map<string, { n: number; desde: number }>();
function bloqueado(chave: string): boolean {
  const t = tentativas.get(chave);
  if (!t) return false;
  if (Date.now() - t.desde > JANELA_MS) { tentativas.delete(chave); return false; }
  return t.n >= 5;
}
function registrarErro(chave: string) {
  const t = tentativas.get(chave);
  if (!t || Date.now() - t.desde > JANELA_MS) tentativas.set(chave, { n: 1, desde: Date.now() });
  else t.n++;
}

const publicoDoUsuario = (u: any) => {
  const a = acessoDoUsuario(u);
  return { id: u.id, nome: u.nome, email: u.email, papel: u.papel, permissoes: a.ver, edicao: a.editar, criado_em: u.criado_em };
};

function cookieSessao(req: any, valor: string, maxAgeSeg: number): string {
  // atrás do servidor do site (https), o pedido chega com x-forwarded-proto=https
  const https = req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  return `${COOKIE}=${encodeURIComponent(valor)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeg}${https ? '; Secure' : ''}`;
}

@Controller('api/auth')
export class AuthController {
  constructor(private readonly prisma: PrismaService) {}
  private get db(): any { return this.prisma as any; }

  @Publico()
  @Post('login')
  async login(@Req() req: any, @Res({ passthrough: true }) res: any, @Body() body: unknown) {
    const b = validar(LoginIn, body);
    const chave = b.email;
    if (bloqueado(chave)) throw erro(429, 'Muitas tentativas erradas. Espere 15 minutos e tente de novo.');
    const u = await this.db.usuario.findUnique({ where: { email: b.email } });
    if (!u || !(await conferirSenha(b.senha, u.senha_hash))) {
      registrarErro(chave);
      throw erro(401, 'E-mail ou senha incorretos.');
    }
    tentativas.delete(chave);
    const { token, id } = novoToken();
    const expira = new Date(Date.now() + DIAS_SESSAO * 86400e3).toISOString();
    await this.db.sessao.create({ data: { id, usuario_id: u.id, expira_em: expira, criado_em: agora() } });
    // aproveita para limpar sessões vencidas
    await this.db.sessao.deleteMany({ where: { expira_em: { lt: new Date().toISOString() } } });
    res.setHeader('Set-Cookie', cookieSessao(req, token, DIAS_SESSAO * 86400));
    return publicoDoUsuario(u);
  }

  @Get('eu')
  eu(@Req() req: any) {
    return req.usuario;
  }

  @Post('sair')
  async sair(@Req() req: any, @Res({ passthrough: true }) res: any) {
    await this.db.sessao.deleteMany({ where: { id: req.sessaoId } });
    res.setHeader('Set-Cookie', cookieSessao(req, '', 0));
    return { ok: true };
  }
}

/** Cadastro de usuários: só administradores. */
@Controller('api/usuarios')
@SoAdmin()
export class UsuariosController {
  constructor(private readonly prisma: PrismaService) {}
  private get db(): any { return this.prisma as any; }

  @Get()
  async listar() {
    const us = await this.db.usuario.findMany({ orderBy: { nome: 'asc' } });
    return us.map(publicoDoUsuario);
  }

  @Post()
  async criar(@Body() body: unknown) {
    const b = validar(UsuarioIn, body);
    const p = problemaNaSenha(b.senha);
    if (p) throw erro(400, p);
    try {
      const u = await this.db.usuario.create({
        data: {
          id: novoId(), nome: b.nome, email: b.email, senha_hash: await gerarHash(b.senha), papel: b.papel,
          permissoes: gravarAcesso(b.papel, b.permissoes, b.edicao), criado_em: agora(),
        },
      });
      return publicoDoUsuario(u);
    } catch (e) {
      if (ehDuplicado(e)) throw erro(400, 'Já existe um usuário com esse e-mail.');
      throw e;
    }
  }

  @Put(':id')
  async editar(@Req() req: any, @Param('id') id: string, @Body() body: unknown) {
    const b = validar(UsuarioIn, body);
    const atual = await this.db.usuario.findUnique({ where: { id } });
    if (!atual) throw erro(404, 'Usuário não encontrado.');
    if (atual.papel === 'admin' && b.papel !== 'admin') {
      // ninguém tira o próprio acesso de administrador, e o sistema nunca fica sem um
      if (id === req.usuario.id) throw erro(400, 'Você não pode tirar o seu próprio acesso de administrador.');
      if ((await this.db.usuario.count({ where: { papel: 'admin' } })) <= 1) throw erro(400, 'O sistema precisa de pelo menos um administrador.');
    }
    const data: any = { nome: b.nome, email: b.email, papel: b.papel, permissoes: gravarAcesso(b.papel, b.permissoes, b.edicao) };
    if (b.senha) {
      const p = problemaNaSenha(b.senha);
      if (p) throw erro(400, p);
      data.senha_hash = await gerarHash(b.senha);
    }
    try {
      const u = await this.db.usuario.update({ where: { id }, data });
      // senha trocada: derruba as sessões abertas desse usuário
      if (b.senha) await this.db.sessao.deleteMany({ where: { usuario_id: id } });
      return publicoDoUsuario(u);
    } catch (e) {
      if (ehDuplicado(e)) throw erro(400, 'Já existe um usuário com esse e-mail.');
      throw e;
    }
  }

  @Delete(':id')
  async apagar(@Req() req: any, @Param('id') id: string) {
    if (id === req.usuario.id) throw erro(400, 'Você não pode apagar o seu próprio usuário.');
    const u = await this.db.usuario.findUnique({ where: { id } });
    if (!u) throw erro(404, 'Usuário não encontrado.');
    if (u.papel === 'admin' && (await this.db.usuario.count({ where: { papel: 'admin' } })) <= 1) {
      throw erro(400, 'Não dá para apagar o último administrador.');
    }
    await this.db.sessao.deleteMany({ where: { usuario_id: id } });
    await this.db.usuario.delete({ where: { id } });
    return { ok: true };
  }
}
