import { Controller, Get, Query, Req } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { EstoqueService } from './estoque/estoque.service';
import { FinanceiroService } from './financeiro/financeiro.service';
import { ContasPagarController } from './contas-pagar/contas-pagar.controller';
import { competencia, diasNoMes, hoje, isoData, parseData, round, soma, somarDias, somarMeses } from './common/util';
import { corteDoMes, saldosAte } from './financeiro/saldos-ate';

/** Dados do Dashboard: saldos, fluxo de caixa, contas a pagar, despesas, estoque e pendências. */
@Controller('api/painel')
export class PainelController {
  constructor(private readonly db: PrismaService, private readonly estoque: EstoqueService, private readonly fin: FinanceiroService) {}

  @Get()
  async painel(@Req() req: any, @Query('mes') mesQ?: string) {
    const h = hoje();
    const mes = /^\d{4}-\d{2}$/.test(mesQ || '') ? mesQ : h.slice(0, 7);
    const [ano, m] = mes.split('-').map(Number);
    const iniMes = `${mes}-01`;
    const fimMes = `${mes}-${String(diasNoMes(ano, m)).padStart(2, '0')}`;

    // ---------- bancos ----------
    const contas = await this.fin.contasComSaldo();
    // saldo de fechamento do mês escolhido (mês atual = hoje) e do mês anterior, para o card e o "Saldo por conta"
    const fech = await saldosAte(this.db, corteDoMes(mes));
    const [aAnt, mAnt] = somarMeses(ano, m, -1);
    const fechAnt = await saldosAte(this.db, corteDoMes(competencia(aAnt, mAnt)));
    const saldoInicial = soma(contas.map((c) => c.saldo_inicial));
    const saldoTotal = soma(contas.map((c) => c.saldo));
    const lancs = await this.db.lancamento.findMany({ select: { data: true, valor: true, categoria_id: true, transf_par_id: true } });
    const porDia: Record<string, number> = {};
    for (const l of lancs) porDia[l.data] = (porDia[l.data] || 0) + l.valor;
    const inicioSerie = isoData(somarDias(parseData(h), -89));
    let acumulado = saldoInicial + soma(Object.entries(porDia).filter(([d]) => d < inicioSerie).map(([, v]) => v));
    const saldoDiario: { data: string; saldo: number }[] = [];
    for (let i = 0; i < 90; i++) {
      const d = isoData(somarDias(parseData(inicioSerie), i));
      acumulado += porDia[d] || 0;
      saldoDiario.push({ data: d, saldo: round(acumulado) });
    }

    // movimentos entre contas da própria empresa (aplicação, resgate, transferência) não são entrada nem saída de verdade
    const cats = Object.fromEntries((await this.db.categoria.findMany()).map((c) => [c.id, c.nome]));
    const INTERNO = /aplica[cç][aã]o|aplic\b|resgate|transfer[eê]ncia/i;
    const interno = (l: any) => !!l.transf_par_id || (l.categoria_id && INTERNO.test(cats[l.categoria_id] || ''));

    // ---------- fluxo de caixa (6 meses até o mês escolhido) ----------
    const fluxo = [];
    for (let k = 5; k >= 0; k--) {
      const [a, mm] = somarMeses(ano, m, -k);
      const comp = competencia(a, mm);
      const doMes = lancs.filter((l) => !interno(l) && l.data.startsWith(comp));
      const entradas = soma(doMes.filter((l) => l.valor > 0).map((l) => l.valor));
      const saidas = -soma(doMes.filter((l) => l.valor < 0).map((l) => l.valor));
      fluxo.push({ mes: comp, entradas: round(entradas), saidas: round(saidas), resultado: round(entradas - saidas) });
    }
    const atual = fluxo[fluxo.length - 1];

    // ---------- despesas por categoria no mês ----------
    // agrupa pelo id (a tela usa o id para abrir Lançamentos já filtrado); '' = sem categoria
    const porCat: Record<string, number> = {};
    for (const l of lancs) {
      if (interno(l) || l.valor >= 0 || l.data < iniMes || l.data > fimMes) continue;
      const id = l.categoria_id && cats[l.categoria_id] ? l.categoria_id : '';
      porCat[id] = (porCat[id] || 0) - l.valor;
    }
    const ordenadas = Object.entries(porCat).sort((a, b) => b[1] - a[1]);
    const despesas: { nome: string; valor: number; categoria_id: string | null; outras?: boolean }[] = ordenadas
      .slice(0, 7)
      .map(([id, valor]) => ({ nome: id ? cats[id] : 'Sem categoria', valor: round(valor), categoria_id: id || null }));
    if (ordenadas.length > 7) despesas.push({ nome: `Outras (${ordenadas.length - 7})`, valor: round(soma(ordenadas.slice(7).map(([, v]) => v))), categoria_id: null, outras: true });

    // ---------- contas a pagar ----------
    const cp = new ContasPagarController(this.db);
    const abertas: any[] = await cp.listar('abertas');
    const resumoCp = await cp.resumo();
    const sete = isoData(somarDias(parseData(h), 7));
    const enxuto = (c: any) => ({ id: c.id, descricao: c.descricao, fornecedor: c.fornecedor, vencimento: c.vencimento, valor: c.valor, origem: c.origem, situacao: c.situacao });
    const vencidas = abertas.filter((c) => c.vencimento < h);
    const proximas = abertas.filter((c) => c.vencimento >= h && c.vencimento <= sete);

    // projeção: saldo de todas as contas (com aplicações) menos as contas a pagar dos próximos 30 dias
    const saldoCorrente = soma(contas.filter((c) => c.tipo !== 'aplicacao').map((c) => c.saldo));
    const projecao: { data: string; saldo: number }[] = [];
    let p = saldoTotal - soma(vencidas.map((c) => c.valor));
    for (let i = 0; i <= 30; i++) {
      const d = isoData(somarDias(parseData(h), i));
      p -= soma(abertas.filter((c) => c.vencimento === d).map((c) => c.valor));
      projecao.push({ data: d, saldo: round(p) });
    }

    // ---------- estoque ----------
    const insumos = await this.db.insumo.findMany();
    const valorGrupo = (g: string) => round(soma(insumos.filter((i) => (i.grupo || 'producao') === g).map((i) => i.estoque_atual * i.custo_medio)));
    const [cmv, perdas, consumo] = await this.estoque.cmvEPerdas(iniMes, fimMes);
    const cmvMeses = [];
    for (let k = 5; k >= 0; k--) {
      const [a, mm] = somarMeses(ano, m, -k);
      const comp = competencia(a, mm);
      const [c, pe, co] = await this.estoque.cmvEPerdas(`${comp}-01`, `${comp}-${String(diasNoMes(a, mm)).padStart(2, '0')}`);
      cmvMeses.push({ mes: comp, cmv: round(c), perdas: round(pe), consumo: round(co) });
    }
    const abaixo = insumos.filter((i) => i.estoque_atual < i.estoque_minimo).map((i) => ({ id: i.id, nome: i.nome, estoque: i.estoque_atual, minimo: i.estoque_minimo, unidade: i.unidade_consumo_nome || i.unidade }));

    // ---------- pendências ----------
    const semId = await this.db.lancamento.count({ where: { valor: { lt: 0 }, categoria_id: null, vinculos: { none: {} }, transf_par_id: null } });
    const chavesEstoque = new Set((await this.db.notaCompra.findMany({ select: { chave_acesso: true } })).map((n) => n.chave_acesso));
    const nfes = await this.db.docFiscal.findMany({ where: { tipo: 'nfe', situacao: 'autorizada' }, select: { chave: true, resumo: true } });
    const cfg = await this.db.configFiscal.findUnique({ where: { id: 'principal' } });

    const resposta = {
      mes, hoje: h,
      bancos: {
        saldo_total: round(saldoTotal), saldo_corrente: round(saldoCorrente),
        contas: contas.map((c) => ({ id: c.id, nome: c.nome, banco: c.banco, tipo: c.tipo, saldo: round(c.saldo) })).sort((a, b) => b.saldo - a.saldo),
        saldo_diario: saldoDiario,
        // saldos no fim do mês escolhido (ou hoje, se for o mês atual): ate, atual, total, total_corrente, contas[{conta_id,nome,banco,tipo,saldo}]
        fechamento: { ...fech, total_mes_anterior: fechAnt.total, ate_mes_anterior: fechAnt.ate },
      },
      mes_atual: atual,
      fluxo,
      despesas,
      contas_pagar: {
        ...resumoCp,
        vencidas: vencidas.map(enxuto), proximos_7_dias: proximas.map(enxuto),
        total_7_dias: round(soma(proximas.map((c) => c.valor))),
        projecao,
      },
      estoque: {
        valor_producao: valorGrupo('producao'), valor_consumo: valorGrupo('uso_consumo'),
        cmv: round(cmv), perdas: round(perdas), consumo: round(consumo), por_mes: cmvMeses, abaixo_minimo: abaixo,
      },
      pendencias: {
        pagamentos_sem_identificacao: semId,
        nfe_sem_entrada: nfes.filter((n) => !n.resumo && !chavesEstoque.has(n.chave)).length,
        nfe_so_resumo: nfes.filter((n) => n.resumo && !chavesEstoque.has(n.chave)).length,
        certificado_dias: cfg?.pfx && cfg?.validade ? Math.floor((new Date(cfg.validade).getTime() - Date.now()) / 86400000) : null,
      },
    };
    return recortarPorPermissao(resposta, req.usuario?.permissoes || []);
  }
}

/**
 * O Dashboard junta números de várias áreas: cada bloco só vai para quem tem acesso à aba de onde ele vem.
 * Bloco sem acesso volta como null (a tela esconde o quadro). Administrador tem todas as permissões.
 */
export function recortarPorPermissao(r: any, permissoes: string[]) {
  const tem = (k: string) => permissoes.includes(k);
  const financeiro = tem('financeiro.visao-geral');
  return {
    mes: r.mes, hoje: r.hoje,
    bancos: financeiro ? r.bancos : null,
    mes_atual: financeiro ? r.mes_atual : null,
    fluxo: financeiro ? r.fluxo : null,
    despesas: financeiro ? r.despesas : null,
    // a projeção parte do saldo dos bancos: só com as duas permissões
    contas_pagar: tem('financeiro.contas-pagar') ? { ...r.contas_pagar, projecao: financeiro ? r.contas_pagar.projecao : null } : null,
    estoque: {
      ...(tem('movimentacoes.cmv') ? { valor_producao: r.estoque.valor_producao, valor_consumo: r.estoque.valor_consumo, cmv: r.estoque.cmv, perdas: r.estoque.perdas, consumo: r.estoque.consumo, por_mes: r.estoque.por_mes } : {}),
      abaixo_minimo: tem('insumos') ? r.estoque.abaixo_minimo : null,
    },
    pendencias: {
      pagamentos_sem_identificacao: tem('financeiro.lancamentos') ? r.pendencias.pagamentos_sem_identificacao : null,
      nfe_sem_entrada: tem('fiscal.notas') ? r.pendencias.nfe_sem_entrada : null,
      nfe_so_resumo: tem('fiscal.notas') ? r.pendencias.nfe_so_resumo : null,
      certificado_dias: tem('fiscal.certificado') ? r.pendencias.certificado_dias : null,
    },
  };
}
