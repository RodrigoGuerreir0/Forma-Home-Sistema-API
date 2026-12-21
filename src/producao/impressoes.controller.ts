import { Body, Controller, Get, Headers, Param, Post, Put, Query } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { PrismaService } from '../prisma.service';
import { Publico } from '../auth/auth.guard';
import { TZ, agora, erro, hoje, novoId, validar } from '../common/util';

/**
 * Integração com as impressoras 3D (painel de impressoras + lançamento automático de produção).
 *
 * Os dados chegam por POST /api/producao/integracao/receber, vindos de um conector externo
 * (nuvem Bambu Lab, serviço intermediário ou um aparelho na rede local). O conector só precisa
 * mandar o formato abaixo; nada aqui depende de qual fonte foi usada.
 *
 * Uma impressão concluída vira lançamento de produção (prod_movimentos, tipo "entrada"):
 *  - sozinha, quando existe regra para o arquivo ("este arquivo = N vasos deste modelo") e a cor é reconhecida;
 *  - senão, fica "pendente" para alguém confirmar na tela (e pode criar a regra para as próximas).
 * Impressão que falhou ou foi cancelada fica como "perda" (filamento gasto, nenhum vaso lançado).
 */

const Filamento = z.object({
  material: z.string().max(40).default(''),
  cor_hex: z.string().max(9).default(''),
  gramas: z.number().min(0).default(0),
});
const ImpressaoIn = z.object({
  id_externo: z.string().min(1).max(80),
  serial: z.string().max(64).default(''),
  nome_impressora: z.string().max(80).default(''),
  titulo: z.string().trim().min(1).max(255),
  inicio: z.string().min(10).max(40),
  fim: z.string().min(10).max(40).nullable().optional(),
  status: z.enum(['imprimindo', 'concluida', 'falhou', 'cancelada']),
  duracao_seg: z.number().int().min(0).nullable().optional(),
  peso_g: z.number().min(0).default(0),
  filamentos: z.array(Filamento).max(16).default([]),
});
const EstadoIn = z.object({
  serial: z.string().min(1).max(64),
  nome: z.string().max(80).default(''),
  estado: z.enum(['imprimindo', 'ociosa', 'pausada', 'falha', 'offline']),
  trabalho_atual: z.string().max(255).nullable().optional(),
  progresso: z.number().int().min(0).max(100).nullable().optional(),
  restante_min: z.number().int().min(0).nullable().optional(),
});
const ReceberIn = z.object({
  origem: z.string().trim().min(1).max(20),
  impressoras: z.array(EstadoIn).max(200).default([]),
  impressoes: z.array(ImpressaoIn).max(1000).default([]),
});
const LancarIn = z.object({
  modelo_id: z.string().min(1),
  cor_id: z.string().min(1),
  quantidade: z.number().int().gt(0).max(10000),
  lembrar: z.boolean().default(false),
  responsavel: z.string().trim().max(80).default(''),
});
const VincularIn = z.object({ serial: z.string().min(1).max(64), impressora_id: z.string().min(1) });

const normalizar = (t: string) => t.trim().toLowerCase().replace(/\.(gcode\.)?3mf$/i, '').replace(/\s+/g, ' ');

/** Dia (AAAA-MM-DD) no fuso de Brasília de um instante ISO. */
function diaLocal(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return hoje();
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

function rgb(hex: string): [number, number, number] | null {
  const h = (hex || '').replace('#', '').slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** Cor cadastrada mais parecida com a do filamento (ou null se nenhuma for próxima o bastante). */
function corPorFilamento(filamentos: any[], cores: any[]): string | null {
  const principal = [...(filamentos || [])].sort((a, b) => (b.gramas || 0) - (a.gramas || 0))[0];
  const alvo = principal && rgb(principal.cor_hex);
  if (!alvo) return null;
  let melhor: any = null;
  let dist = Infinity;
  for (const c of cores) {
    const v = c.ativo && rgb(c.hex);
    if (!v) continue;
    const d = Math.hypot(v[0] - alvo[0], v[1] - alvo[1], v[2] - alvo[2]);
    if (d < dist) { dist = d; melhor = c; }
  }
  return melhor && dist <= 60 ? melhor.id : null;
}

function tokenConfere(recebido: string | undefined): boolean {
  const esperado = process.env.INTEGRACAO_TOKEN || '';
  if (!esperado || !recebido) return false;
  const a = Buffer.from(recebido);
  const b = Buffer.from(esperado);
  return a.length === b.length && timingSafeEqual(a, b);
}

@Controller('api/producao')
export class ImpressoesController {
  constructor(private readonly prisma: PrismaService) {}
  private get db(): any { return this.prisma as any; }

  /** Sugestão de lançamento para uma impressão: regra do arquivo + cor pelo filamento (só modelo e cor ativos). */
  private sugestao(imp: any, regras: Map<string, any>, cores: any[], modelos: any[]) {
    const regra = regras.get(normalizar(imp.titulo));
    const corAuto = corPorFilamento(imp.filamentos as any[], cores);
    const modeloOk = !!regra && modelos.some((m: any) => m.id === regra.modelo_id && m.ativo);
    const corRegraOk = !!regra?.cor_id && cores.some((c: any) => c.id === regra.cor_id && c.ativo);
    return {
      modelo_id: modeloOk ? regra.modelo_id : null,
      quantidade: regra?.quantidade || null,
      cor_id: (corRegraOk ? regra.cor_id : null) || corAuto,
      cor_auto: corAuto,
      tem_regra: !!regra,
    };
  }

  private async lancarMovimento(tx: any, imp: any, d: { modelo_id: string; cor_id: string; quantidade: number; responsavel: string }) {
    // trava contra lançamento duplicado (dois cliques, duas abas ou o conector ao mesmo tempo)
    const livre = await tx.prodImpressao.updateMany({ where: { id: imp.id, situacao: { not: 'lancada' } }, data: { situacao: 'lancada' } });
    if (!livre.count) throw erro(400, 'Esta impressão já foi lançada na produção.');
    const lote = novoId();
    await tx.prodMovimento.create({
      data: {
        id: novoId(), tipo: 'entrada', data: imp.data, modelo_id: d.modelo_id, cor_id: d.cor_id, quantidade: d.quantidade,
        impressora_id: imp.impressora_id || null, responsavel: d.responsavel, observacao: `Impressão: ${imp.titulo}`.slice(0, 500),
        lote, criado_em: agora(),
      },
    });
    // atualizado_em fica como está: ele marca a última vez que o conector mandou dados (vira "última sincronização")
    await tx.prodImpressao.update({ where: { id: imp.id }, data: { situacao: 'lancada', lote } });
  }

  /** Cria as 18 impressoras padrão se ainda não houver nenhuma (o mesmo que /producao/cadastros faz). */
  private async garantirImpressoras() {
    if ((await this.db.prodImpressora.count()) > 0) return;
    await this.db.prodImpressora.createMany({
      data: Array.from({ length: 18 }, (_, i) => ({ id: novoId(), nome: `Impressora ${String(i + 1).padStart(2, '0')}`, criado_em: agora() })),
    });
  }

  // ---------- entrada de dados do conector ----------
  // o conector não tem login: se identifica pelo INTEGRACAO_TOKEN
  @Publico()
  @Post('integracao/receber')
  async receber(@Headers('x-integracao-token') token: string | undefined, @Body() body: unknown) {
    if (!process.env.INTEGRACAO_TOKEN) throw erro(503, 'Integração com as impressoras não configurada (defina INTEGRACAO_TOKEN na API).');
    if (!tokenConfere(token)) throw erro(401, 'Token da integração inválido.');
    const b = validar(ReceberIn, body);
    const quando = agora();

    await this.garantirImpressoras();
    const impressoras = await this.db.prodImpressora.findMany();
    const porSerial = new Map<string, any>(impressoras.filter((i: any) => i.serial).map((i: any) => [i.serial, i]));
    const porNome = new Map<string, any>(impressoras.map((i: any) => [i.nome.trim().toLowerCase(), i]));
    // máquina nova cujo nome bate com uma impressora cadastrada sem vínculo: vincula sozinha
    const vincular = async (serial: string, nome: string) => {
      if (serial && porSerial.has(serial)) return porSerial.get(serial);
      if (!nome) return null;
      const i = porNome.get(nome.trim().toLowerCase());
      if (!serial) return i || null; // conector que não manda número de série: casa só pelo nome
      if (!i || i.serial) return null;
      await this.db.prodImpressora.update({ where: { id: i.id }, data: { serial } });
      i.serial = serial;
      porSerial.set(serial, i);
      return i;
    };

    let estados = 0;
    for (const e of b.impressoras) {
      const i = await vincular(e.serial, e.nome);
      if (!i) continue;
      await this.db.prodImpressora.update({
        where: { id: i.id },
        data: { estado: e.estado, trabalho_atual: e.trabalho_atual || null, progresso: e.progresso ?? null, restante_min: e.restante_min ?? null, estado_em: quando },
      });
      estados++;
    }

    const [regrasL, cores, modelos] = await Promise.all([this.db.prodRegraImpressao.findMany(), this.db.prodCor.findMany(), this.db.prodModelo.findMany()]);
    const regras = new Map<string, any>(regrasL.map((r: any) => [r.titulo, r]));
    const r = { novas: 0, atualizadas: 0, lancadas: 0, pendentes: 0, perdas: 0 };

    for (const x of b.impressoes) {
      const imp = await vincular(x.serial, x.nome_impressora);
      const dados = {
        serial: x.serial, impressora_id: imp?.id || null, titulo: x.titulo, inicio: x.inicio, fim: x.fim || null,
        data: diaLocal(x.fim || x.inicio), status: x.status, duracao_seg: x.duracao_seg ?? null, peso_g: x.peso_g,
        filamentos: x.filamentos, atualizado_em: quando,
      };
      const atual = await this.db.prodImpressao.findUnique({ where: { origem_id_externo: { origem: b.origem, id_externo: x.id_externo } } });
      let reg: any;
      if (!atual) {
        reg = await this.db.prodImpressao.create({ data: { id: novoId(), origem: b.origem, id_externo: x.id_externo, situacao: 'aguardando', criado_em: quando, ...dados } });
        r.novas++;
      } else {
        // impressão já lançada ou descartada não muda mais de situação
        reg = await this.db.prodImpressao.update({ where: { id: atual.id }, data: dados });
        r.atualizadas++;
        if (atual.situacao !== 'aguardando') continue;
      }

      if (x.status === 'imprimindo') continue;
      if (x.status !== 'concluida') {
        await this.db.prodImpressao.update({ where: { id: reg.id }, data: { situacao: 'perda' } });
        r.perdas++;
        continue;
      }
      const s = this.sugestao(reg, regras, cores, modelos);
      if (s.modelo_id && s.cor_id && s.quantidade) {
        await this.db.$transaction((tx: any) => this.lancarMovimento(tx, reg, { modelo_id: s.modelo_id!, cor_id: s.cor_id!, quantidade: s.quantidade, responsavel: 'Automático (impressora)' }));
        r.lancadas++;
      } else {
        await this.db.prodImpressao.update({ where: { id: reg.id }, data: { situacao: 'pendente' } });
        r.pendentes++;
      }
    }
    return { ok: true, impressoras_atualizadas: estados, ...r };
  }

  // ---------- painel ----------
  @Get('painel')
  async painel() {
    const h = hoje();
    await this.garantirImpressoras();
    const [impressoras, doDia, entradas, pendentes, semVinculo, ultima] = await Promise.all([
      this.db.prodImpressora.findMany({ where: { ativa: true }, orderBy: { nome: 'asc' } }),
      this.db.prodImpressao.findMany({ where: { data: h } }),
      this.db.prodMovimento.findMany({ where: { data: h, tipo: 'entrada' } }),
      this.db.prodImpressao.count({ where: { situacao: 'pendente' } }),
      this.db.prodImpressao.findMany({ where: { impressora_id: null, serial: { not: '' } }, distinct: ['serial'], select: { serial: true } }),
      this.db.prodImpressao.findFirst({ orderBy: { atualizado_em: 'desc' }, select: { atualizado_em: true } }),
    ]);
    const ultimasPor = await Promise.all(impressoras.map((i: any) =>
      this.db.prodImpressao.findFirst({ where: { impressora_id: i.id, status: { not: 'imprimindo' } }, orderBy: { inicio: 'desc' } })));

    // filamento gasto = só o que terminou (concluída, falhou ou cancelada); o que ainda imprime entra quando acabar
    const terminadas = doDia.filter((x: any) => x.status !== 'imprimindo');
    const linhas = impressoras.map((i: any, n: number) => {
      const dela = terminadas.filter((x: any) => x.impressora_id === i.id);
      const u = ultimasPor[n];
      return {
        id: i.id, nome: i.nome, serial: i.serial,
        estado: i.estado, trabalho_atual: i.trabalho_atual, progresso: i.progresso, restante_min: i.restante_min, estado_em: i.estado_em,
        hoje: {
          concluidas: dela.filter((x: any) => x.status === 'concluida').length,
          falhas: dela.filter((x: any) => x.status === 'falhou' || x.status === 'cancelada').length,
          gramas: Math.round(dela.reduce((a: number, x: any) => a + (x.peso_g || 0), 0)),
          vasos: entradas.filter((m: any) => m.impressora_id === i.id).reduce((a: number, m: any) => a + m.quantidade, 0),
        },
        ultima: u ? { titulo: u.titulo, status: u.status, fim: u.fim } : null,
        // impressões do dia (inclusive a que está rodando) para a linha do tempo de 0h a 24h
        trilha: doDia.filter((x: any) => x.impressora_id === i.id)
          .map((x: any) => ({ inicio: x.inicio, fim: x.fim, status: x.status, titulo: x.titulo }))
          .sort((a: any, b: any) => String(a.inicio).localeCompare(String(b.inicio))),
      };
    });
    const conta = (st: string) => linhas.filter((l: any) => l.estado === st).length;
    // última vez que o conector mandou algo: estado de alguma impressora ou dados de alguma impressão
    const sinc = [ultima?.atualizado_em, ...impressoras.map((i: any) => i.estado_em)].filter(Boolean).sort().pop() || null;
    return {
      hoje: h,
      configurada: !!process.env.INTEGRACAO_TOKEN,
      ultima_sincronizacao: sinc,
      totais: {
        imprimindo: conta('imprimindo'),
        ociosas: conta('ociosa'),
        com_problema: conta('falha') + conta('pausada'),
        offline: conta('offline'),
        concluidas_hoje: doDia.filter((x: any) => x.status === 'concluida').length,
        falhas_hoje: doDia.filter((x: any) => x.status === 'falhou' || x.status === 'cancelada').length,
        gramas_hoje: Math.round(terminadas.reduce((a: number, x: any) => a + (x.peso_g || 0), 0)),
        gramas_perdidas_hoje: Math.round(doDia.filter((x: any) => x.status === 'falhou' || x.status === 'cancelada').reduce((a: number, x: any) => a + (x.peso_g || 0), 0)),
        vasos_hoje: entradas.reduce((a: number, m: any) => a + m.quantidade, 0),
        pendentes,
      },
      impressoras: linhas,
      sem_vinculo: semVinculo.map((s: any) => s.serial),
    };
  }

  // ---------- impressões ----------
  @Get('impressoes')
  async listar(@Query('situacao') situacao?: string, @Query('inicio') inicio?: string, @Query('fim') fim?: string) {
    const where: any = {};
    if (situacao) where.situacao = { in: situacao.split(',') };
    if (inicio || fim) where.data = { ...(inicio ? { gte: inicio } : {}), ...(fim ? { lte: fim } : {}) };
    const [imps, impressoras, regrasL, cores, modelos] = await Promise.all([
      this.db.prodImpressao.findMany({ where, orderBy: { inicio: 'desc' }, take: 300 }),
      this.db.prodImpressora.findMany(), this.db.prodRegraImpressao.findMany(), this.db.prodCor.findMany(), this.db.prodModelo.findMany(),
    ]);
    const nomeImp = new Map(impressoras.map((i: any) => [i.id, i.nome]));
    const regras = new Map<string, any>(regrasL.map((r: any) => [r.titulo, r]));
    const lotes = imps.filter((i: any) => i.lote).map((i: any) => i.lote);
    const movs = lotes.length ? await this.db.prodMovimento.findMany({ where: { lote: { in: lotes } } }) : [];
    const nomeMod = new Map(modelos.map((m: any) => [m.id, m.nome]));
    const corPor = new Map(cores.map((c: any) => [c.id, c]));
    return imps.map((i: any) => {
      const m = movs.find((x: any) => x.lote === i.lote);
      return {
        ...i,
        impressora: i.impressora_id ? nomeImp.get(i.impressora_id) || '' : '',
        sugestao: i.situacao === 'pendente' || i.situacao === 'ignorada' ? this.sugestao(i, regras, cores, modelos) : null,
        lancamento: m ? { modelo: nomeMod.get(m.modelo_id) || '?', cor: (corPor.get(m.cor_id) as any)?.nome || '?', hex: (corPor.get(m.cor_id) as any)?.hex || '', quantidade: m.quantidade } : null,
      };
    });
  }

  @Post('impressoes/:id/lancar')
  async lancar(@Param('id') id: string, @Body() body: unknown) {
    const b = validar(LancarIn, body);
    const imp = await this.db.prodImpressao.findUnique({ where: { id } });
    if (!imp) throw erro(404, 'Impressão não encontrada.');
    if (imp.situacao === 'lancada') throw erro(400, 'Esta impressão já foi lançada na produção.');
    if (imp.status !== 'concluida') throw erro(400, 'Só impressões concluídas viram produção.');
    if (!(await this.db.prodModelo.findUnique({ where: { id: b.modelo_id } }))) throw erro(400, 'Modelo não encontrado.');
    if (!(await this.db.prodCor.findUnique({ where: { id: b.cor_id } }))) throw erro(400, 'Cor não encontrada.');
    let regra: any = null;
    await this.db.$transaction(async (tx: any) => {
      await this.lancarMovimento(tx, imp, { modelo_id: b.modelo_id, cor_id: b.cor_id, quantidade: b.quantidade, responsavel: b.responsavel });
      if (b.lembrar) {
        // cor só fica fixa na regra se for diferente da que o filamento já indica
        const corAuto = corPorFilamento(imp.filamentos as any[], await tx.prodCor.findMany());
        const titulo = normalizar(imp.titulo);
        const dados = { modelo_id: b.modelo_id, quantidade: b.quantidade, cor_id: corAuto === b.cor_id ? null : b.cor_id };
        regra = await tx.prodRegraImpressao.upsert({ where: { titulo }, create: { id: novoId(), titulo, criado_em: agora(), ...dados }, update: dados });
      }
    });

    // a regra nova vale também para as outras impressões do mesmo arquivo que estavam esperando confirmação
    let outras = 0;
    if (regra) {
      const [pend, cores, modelos] = await Promise.all([
        this.db.prodImpressao.findMany({ where: { situacao: 'pendente', status: 'concluida', id: { not: imp.id } } }),
        this.db.prodCor.findMany(), this.db.prodModelo.findMany(),
      ]);
      const regras = new Map<string, any>([[regra.titulo, regra]]);
      for (const p of pend) {
        if (normalizar(p.titulo) !== regra.titulo) continue;
        const s = this.sugestao(p, regras, cores, modelos);
        if (!s.modelo_id || !s.cor_id || !s.quantidade) continue;
        try {
          await this.db.$transaction((tx: any) => this.lancarMovimento(tx, p, { modelo_id: s.modelo_id!, cor_id: s.cor_id!, quantidade: s.quantidade, responsavel: b.responsavel || 'Automático (impressora)' }));
          outras++;
        } catch { /* lançada por outro caminho ao mesmo tempo: segue */ }
      }
    }
    return { ok: true, outras_lancadas: outras };
  }

  @Post('impressoes/:id/ignorar')
  async ignorar(@Param('id') id: string) {
    const imp = await this.db.prodImpressao.findUnique({ where: { id } });
    if (!imp) throw erro(404, 'Impressão não encontrada.');
    if (imp.situacao !== 'pendente') throw erro(400, 'Só impressões pendentes podem ser ignoradas.');
    await this.db.prodImpressao.update({ where: { id }, data: { situacao: 'ignorada' } });
    return { ok: true };
  }

  @Post('impressoes/:id/reabrir')
  async reabrir(@Param('id') id: string) {
    const imp = await this.db.prodImpressao.findUnique({ where: { id } });
    if (!imp) throw erro(404, 'Impressão não encontrada.');
    if (imp.situacao !== 'ignorada') throw erro(400, 'Só impressões ignoradas podem voltar para pendentes.');
    await this.db.prodImpressao.update({ where: { id }, data: { situacao: 'pendente' } });
    return { ok: true };
  }

  // ---------- vínculo máquina da integração -> impressora cadastrada ----------
  @Put('integracao/vincular')
  async vincular(@Body() body: unknown) {
    const b = validar(VincularIn, body);
    const imp = await this.db.prodImpressora.findUnique({ where: { id: b.impressora_id } });
    if (!imp) throw erro(404, 'Impressora não encontrada.');
    await this.db.$transaction(async (tx: any) => {
      // a impressora cadastrada deixa a máquina antiga (se tinha): as impressões dela voltam a ficar sem vínculo
      if (imp.serial && imp.serial !== b.serial) {
        await tx.prodImpressao.updateMany({ where: { serial: imp.serial }, data: { impressora_id: null } });
      }
      await tx.prodImpressora.updateMany({ where: { serial: b.serial }, data: { serial: null } });
      await tx.prodImpressora.update({ where: { id: imp.id }, data: { serial: b.serial } });
      await tx.prodImpressao.updateMany({ where: { serial: b.serial }, data: { impressora_id: imp.id } });
    });
    return { ok: true };
  }

  @Get('regras-impressao')
  async regras() {
    const [regras, modelos, cores] = await Promise.all([
      this.db.prodRegraImpressao.findMany({ orderBy: { titulo: 'asc' } }), this.db.prodModelo.findMany(), this.db.prodCor.findMany(),
    ]);
    const mo = new Map(modelos.map((m: any) => [m.id, m.nome]));
    const co = new Map(cores.map((c: any) => [c.id, c.nome]));
    return regras.map((r: any) => ({ ...r, modelo: mo.get(r.modelo_id) || '?', cor: r.cor_id ? co.get(r.cor_id) || '?' : null }));
  }

  @Post('regras-impressao/:id/apagar')
  async apagarRegra(@Param('id') id: string) {
    await this.db.prodRegraImpressao.delete({ where: { id } }).catch(() => { throw erro(404, 'Regra não encontrada.'); });
    return { ok: true };
  }
}
