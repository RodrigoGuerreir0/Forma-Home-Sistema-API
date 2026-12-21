import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import { erro, hoje, validar, zData, zn } from '../common/util';
import { PrismaService } from '../prisma.service';
import { BANCOS, FinanceiroService } from './financeiro.service';
import { gerarRelatorio, gerarZip } from './relatorio';
import { planilhaNotas, lerNfe, classificacaoDosItens, NotaEntrada } from '../fiscal/planilha-notas';
import { AnexoIn, enviarPdf, lerPdf } from '../common/anexos';

const ContaIn = z.object({
  nome: z.string().trim().min(1),
  banco: z.string().min(1),
  saldo_inicial: zn(z.number().default(0)),
  tipo: z.enum(['corrente', 'aplicacao']).default('corrente'),
});
const CategoriaIn = z.object({ nome: z.string().trim().min(1) });
const Linha = z.object({ data: zData, descricao: z.string().default(''), documento: z.string().default(''), valor: zn(z.number()) });
const ExtratoIn = z.object({
  conta_id: z.string(),
  linhas: z.array(Linha).min(1).max(20000),
  mesclar: z.record(z.string()).default({}),
});
const ManualIn = z.object({
  tipo: z.enum(['entrada', 'saida']),
  conta_id: z.string().min(1),
  data: zData,
  descricao: z.string().min(1),
  valor: zn(z.number().gt(0)),
  categoria_id: z.string().min(1),
  observacao: z.string().default(''),
});
const PatchIn = z.object({ categoria_id: z.string().nullable().optional(), observacao: z.string().nullable().optional() });
const VinculosIn = z.object({ vinculos: z.array(z.object({ nota_id: z.string(), valor: zn(z.number().gt(0)) })) });
const FreteIn = z.object({
  criterio: z.enum(['valor', 'quantidade']).default('valor'),
  notas: z.array(z.object({ nota_id: z.string(), valor: zn(z.number().gt(0)) })).min(1),
});
const DocsFiscaisIn = z.object({ docs: z.array(z.object({ doc_id: z.string(), valor: zn(z.number().gt(0)) })) });
const AplicacaoIn = z.object({ ids: z.array(z.string()).min(1).max(5000), conta_destino_id: z.string() });
// sobrescrever: troca também a categoria de quem já tem uma (seleção múltipla da tela de Lançamentos)
const LoteIn = z.object({ ids: z.array(z.string()).min(1).max(5000), categoria_id: z.string(), sobrescrever: z.boolean().default(false) });
const LancIdIn = z.object({ lancamento_id: z.string() });

const vazio = (v?: string) => v || undefined;

@Controller('api/fin')
export class FinanceiroController {
  constructor(private readonly s: FinanceiroService, private readonly db: PrismaService) {}

  @Get('bancos')
  bancos() {
    return BANCOS;
  }

  @Get('contas')
  contas() {
    return this.s.contasComSaldo();
  }

  @Post('contas')
  criarConta(@Body() b: any) {
    return this.s.criarConta(validar(ContaIn, b));
  }

  @Put('contas/:id')
  editarConta(@Param('id') id: string, @Body() b: any) {
    return this.s.editarConta(id, validar(ContaIn, b));
  }

  @Get('categorias')
  categorias() {
    return this.s.listarCategorias();
  }

  @Post('categorias')
  criarCategoria(@Body() b: any) {
    return this.s.criarCategoria(validar(CategoriaIn, b).nome);
  }

  @Put('categorias/:id')
  editarCategoria(@Param('id') id: string, @Body() b: any) {
    return this.s.editarCategoria(id, validar(CategoriaIn, b).nome);
  }

  @Delete('categorias/:id')
  excluirCategoria(@Param('id') id: string) {
    return this.s.excluirCategoria(id);
  }

  @Post('extrato/verificar')
  verificarExtrato(@Body() b: any) {
    return this.s.verificarExtrato(validar(ExtratoIn, b));
  }

  @Post('extrato/importar')
  importarExtrato(@Body() b: any) {
    return this.s.importarExtrato(validar(ExtratoIn, b));
  }

  @Post('lancamentos/manual')
  criarManual(@Body() b: any) {
    return this.s.criarManual(validar(ManualIn, b));
  }

  @Put('lancamentos/:id/manual')
  editarManual(@Param('id') id: string, @Body() b: any) {
    return this.s.editarManual(id, validar(ManualIn, b));
  }

  @Get('lancamentos')
  lancamentos(@Query() q: any) {
    return this.s.listarLancamentos({
      conta_id: vazio(q.conta_id), inicio: vazio(q.inicio), fim: vazio(q.fim), tipo: vazio(q.tipo), situacao: vazio(q.situacao), busca: vazio(q.busca), valor: vazio(q.valor),
      categoria_id: vazio(q.categoria_id),
    });
  }

  @Get('transferencias/destino')
  destinoTransferencia(@Query() q: any) {
    return this.s.destinoTransferencia(String(q.categoria_id || ''), String(q.conta_id || ''), String(q.tipo || ''));
  }

  @Get('transferencias/revisao')
  revisaoTransferencias(@Query() q: any) {
    return this.s.revisarTransferencias(vazio(q.inicio), vazio(q.fim), false);
  }

  @Post('transferencias/aplicar')
  aplicarTransferencias(@Body() b: any) {
    return this.s.revisarTransferencias(b?.inicio || undefined, b?.fim || undefined, true);
  }

  /** Saldo consolidado da(s) conta(s) no período: saldo anterior, entradas, saídas, saldo final e o saldo após cada lançamento. */
  @Get('lancamentos/saldo')
  saldoPeriodo(@Query() q: any) {
    return this.s.saldoPeriodo(vazio(q.conta_id), vazio(q.inicio), vazio(q.fim));
  }

  @Post('lancamentos/categoria-lote')
  categoriaLote(@Body() b: any) {
    return this.s.categoriaEmLote(validar(LoteIn, b));
  }

  @Patch('lancamentos/:id')
  editarLancamento(@Param('id') id: string, @Body() b: any) {
    validar(PatchIn, b);
    return this.s.editarLancamento(id, b || {});
  }

  @Post('lancamentos/:id/lembrar-categoria')
  lembrar(@Param('id') id: string) {
    return this.s.lembrarCategoria(id);
  }

  @Post('aplicacoes/confirmar')
  aplicacoes(@Body() b: any) {
    return this.s.confirmarAplicacoes(validar(AplicacaoIn, b));
  }

  @Delete('lancamentos/:id/transferencia')
  removerTransferencia(@Param('id') id: string) {
    return this.s.removerTransferencia(id);
  }

  @Delete('lancamentos/:id')
  excluirLancamento(@Param('id') id: string, @Query('importacao_inteira') inteira?: string) {
    return this.s.excluirLancamento(id, inteira === 'true' || inteira === '1');
  }

  @Put('lancamentos/:id/vinculos')
  vinculos(@Param('id') id: string, @Body() b: any) {
    return this.s.salvarVinculos(id, validar(VinculosIn, b));
  }

  // ---- anexos (PDF) do lançamento ----
  @Get('lancamentos/:id/anexos')
  async anexos(@Param('id') id: string) {
    return (await this.s.anexosDoLancamento([id])).map(({ lancamento_id, conta_id, ...a }) => a);
  }

  @Post('lancamentos/:id/anexos')
  anexar(@Param('id') id: string, @Body() body: any) {
    const b = validar(AnexoIn, body);
    return this.s.anexarNoLancamento(id, b, lerPdf(b.base64, b.nome));
  }

  @Get('lancamentos/anexos/:anexoId')
  async abrirAnexo(@Param('anexoId') anexoId: string, @Query('baixar') baixar: string, @Res() res: any) {
    const a = await this.db.anexoLancamento.findUnique({ where: { id: anexoId } });
    if (!a) return res.status(404).json({ detail: 'Anexo não encontrado' });
    enviarPdf(res, a.nome, a.conteudo, !!baixar);
  }

  @Delete('lancamentos/anexos/:anexoId')
  async excluirAnexo(@Param('anexoId') anexoId: string) {
    const r = await this.db.anexoLancamento.deleteMany({ where: { id: anexoId } });
    if (!r.count) return { ok: false };
    return { ok: true };
  }

  // ---- sugestões e notas do Fiscal ligadas ----
  @Get('lancamentos/:id/sugestoes')
  sugestoes(@Param('id') id: string) {
    return this.s.sugestoesDoLancamento(id);
  }

  @Get('lancamentos/:id/fiscais-disponiveis')
  fiscaisDisponiveis(@Param('id') id: string) {
    return this.s.fiscaisParaLigar(id);
  }

  @Put('lancamentos/:id/docs-fiscais')
  docsFiscais(@Param('id') id: string, @Body() b: any) {
    return this.s.salvarDocsFiscais(id, validar(DocsFiscaisIn, b));
  }

  @Get('notas')
  notas() {
    return this.s.notasComPagamento();
  }

  /** Dá a nota de compra como quitada mesmo com diferença (desconto, abatimento, centavos...). */
  @Post('notas/:id/quitar')
  async quitarNota(@Param('id') id: string, @Body() b: any) {
    const v = validar(z.object({ motivo: z.string().trim().max(255).default('') }), b);
    const r = await (this.db as any).notaCompra.updateMany({ where: { id }, data: { quitada_em: hoje(), quitada_motivo: v.motivo } });
    if (!r.count) throw erro(404, 'Nota não encontrada');
    return { ok: true };
  }

  @Delete('notas/:id/quitar')
  async reabrirNota(@Param('id') id: string) {
    await (this.db as any).notaCompra.updateMany({ where: { id }, data: { quitada_em: null, quitada_motivo: '' } });
    return { ok: true };
  }

  @Get('frete/notas')
  freteNotas() {
    return this.s.notasParaFrete();
  }

  @Put('lancamentos/:id/frete')
  salvarFrete(@Param('id') id: string, @Body() b: any) {
    return this.s.salvarFrete(id, validar(FreteIn, b));
  }

  @Delete('lancamentos/:id/frete')
  removerFrete(@Param('id') id: string) {
    return this.s.removerFrete(id);
  }

  @Get('dashboard')
  dashboard(@Query() q: any) {
    return this.s.dashboard({ conta_id: vazio(q.conta_id), inicio: vazio(q.inicio), fim: vazio(q.fim) });
  }

  @Get('relatorio.xlsx')
  async relatorioXlsx(@Query() q: any, @Res() res: any) {
    const d = await this.s.dadosRelatorio(vazio(q.conta_id), vazio(q.inicio), vazio(q.fim));
    const buf = await gerarRelatorio(d);
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${d.nome}.xlsx"`,
    });
    res.send(buf);
  }

  /** Planilha "Resumo das notas.xlsx" (fornecedores, valores, impostos e DIFAL) que vai na pasta Notas fiscais. */
  private async resumoNotas(entradas: NotaEntrada[]): Promise<Buffer | undefined> {
    if (!entradas.length) return undefined;
    const lidas = entradas.map((e) => (e.xml ? lerNfe(e.xml) : null));
    const classificar = await classificacaoDosItens(this.db, lidas.filter(Boolean).map((n: any) => ({ chave: n.chave, cnpj: n.cnpj, codigos: n.itens.map((i: any) => i.codigo) })));
    const cfg = await this.db.configFiscal.findUnique({ where: { id: 'principal' } }).catch(() => null);
    return planilhaNotas(entradas, cfg?.uf || 'SP', classificar);
  }

  @Get('relatorio.zip')
  async relatorioZip(@Query() q: any, @Res() res: any) {
    const d = await this.s.dadosRelatorio(vazio(q.conta_id), vazio(q.inicio), vazio(q.fim));
    const xlsx = await gerarRelatorio(d);
    const notas: any[] = [...Object.values<any>(d.notas)];
    // notas do Fiscal ligadas aos pagamentos também vão para a pasta de notas
    for (const f of d.docsFiscais || []) {
      notas.push({ numero: `${f.tipo === 'nfse' ? 'NFS-e ' : ''}${f.numero}`, fornecedor: f.emitente_nome, chave_acesso: f.chave });
    }
    const chaves = notas.map((n) => n.chave_acesso);
    const xmls = Object.fromEntries((chaves.length ? await this.db.notaXml.findMany({ where: { chave_acesso: { in: chaves } } }) : []).map((x) => [x.chave_acesso, x.xml]));
    for (const f of d.docsFiscais || []) if (f.xml && !xmls[f.chave]) xmls[f.chave] = f.xml;
    const anexos = await this.s.anexosDoLancamento(d.lancIds, true);
    const resumo = await this.resumoNotas(notas.map((n) => ({ xml: xmls[n.chave_acesso], numero: n.numero, fornecedor: n.fornecedor, chave: n.chave_acesso })));
    const buf = await gerarZip(d.nome, xlsx, notas, xmls, anexos, d.lancPorId, resumo);
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${d.nome}.zip"` });
    res.send(buf);
  }

  @Get('devolucoes')
  devolucoes(@Query('status') status?: string) {
    return this.s.devolucoesComNome(status ? { status } : {});
  }

  @Post('devolucoes/:id/vincular')
  vincularDevolucao(@Param('id') id: string, @Body() b: any) {
    return this.s.vincularDevolucao(id, validar(LancIdIn, b).lancamento_id);
  }

  @Delete('devolucoes/:id/vincular')
  desvincularDevolucao(@Param('id') id: string) {
    return this.s.desvincularDevolucao(id);
  }
}
