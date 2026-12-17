import { Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { validar, zData, zn } from '../common/util';
import { EstoqueService } from './estoque.service';

const Unidade = z.enum(['un', 'g', 'kg', 'ml', 'l', 'm', 'cm']);
const Motivo = z.enum(['venda', 'perda', 'uso_interno', 'ajuste', 'devolucao_fornecedor']);
const posOpt = zn(z.number().gt(0).nullable().optional());

const InsumoIn = z.object({
  nome: z.string().trim().min(1),
  unidade: Unidade,
  estoque_minimo: zn(z.number().min(0)),
  estoque_inicial: zn(z.number().min(0).default(0)),
  custo_inicial: zn(z.number().min(0).default(0)),
  embalagem_nome: z.string().default(''),
  embalagem_qtd: posOpt,
  unidade_consumo_nome: z.string().default(''),
  corte_isopor: z.boolean().default(false),
  grupo: z.enum(['producao', 'uso_consumo']).default('producao'),
});
const InsumoUpdate = InsumoIn.omit({ estoque_inicial: true, custo_inicial: true });

const FichaItem = z.object({ insumo_id: z.string(), quantidade: zn(z.number().gt(0)) });
const ProdutoIn = z.object({
  nome: z.string().trim().min(1),
  sku: z.string().default(''),
  mao_de_obra: zn(z.number().min(0).default(0)),
  ficha: z.array(FichaItem).default([]),
});

const VerificarIn = z.object({
  notas: z.array(z.object({ chave_acesso: z.string(), cnpj_fornecedor: z.string(), codigos: z.array(z.string()) })),
});
const NovoInsumo = z.object({ nome: z.string().trim().min(1), unidade: Unidade, estoque_minimo: zn(z.number().min(0).default(0)), grupo: z.enum(['producao', 'uso_consumo']).default('producao') });
const ItemImport = z.object({
  codigo_produto_xml: z.string(),
  descricao: z.string().default(''),
  unidade_xml: z.string().default(''),
  quantidade_xml: zn(z.number().gt(0)),
  valor_unitario: zn(z.number().min(0)),
  valor_produto: zn(z.number().min(0)),
  valor_total_item: zn(z.number().min(0).nullable().optional()),
  fator_conversao: zn(z.number().gt(0)),
  insumo_id: z.string().nullable().optional(),
  novo_insumo: NovoInsumo.nullable().optional(),
  // item é um bem do ativo imobilizado (não entra no estoque; vai para Contabilidade › Imobilizado)
  imobilizado: z.object({
    descricao: z.string().trim().min(1).max(255),
    conta: z.string().regex(/^1\.2\.3\.0\d$/),
    vida_util_anos: zn(z.number().gt(0).max(100)),
  }).nullable().optional(),
});
const NotaImport = z.object({
  chave_acesso: z.string().min(1),
  numero: z.string().default(''),
  fornecedor: z.string().default(''),
  cnpj_fornecedor: z.string().default(''),
  data_emissao: zData,
  valor_total: zn(z.number().default(0)),
  v_frete: zn(z.number().min(0).default(0)),
  v_seg: zn(z.number().min(0).default(0)),
  v_outro: zn(z.number().min(0).default(0)),
  v_desc: zn(z.number().min(0).default(0)),
  xml: z.string().max(5_000_000).nullable().optional(),
  itens: z.array(ItemImport).min(1),
});
const NotaXmlIn = z.object({ chave_acesso: z.string().min(1), xml: z.string().min(1).max(5_000_000) });
const BaixaIn = z.object({
  alvo: z.enum(['insumo', 'produto']),
  alvo_id: z.string(),
  quantidade: zn(z.number().gt(0)),
  motivo: Motivo,
  data: zData,
  fornecedor: z.string().default(''),
  nf_origem: z.string().default(''),
  valor_receber: zn(z.number().min(0).nullable().optional()),
});

@Controller('api')
export class EstoqueController {
  constructor(private readonly s: EstoqueService) {}

  @Get('me')
  me() {
    return { user_id: 'local' };
  }

  @Get('insumos')
  listarInsumos() {
    return this.s.listarInsumos();
  }

  @Post('insumos')
  criarInsumo(@Body() body: any) {
    return this.s.criarInsumo(validar(InsumoIn, body));
  }

  @Put('insumos/:id')
  editarInsumo(@Param('id') id: string, @Body() body: any) {
    return this.s.editarInsumo(id, validar(InsumoUpdate, body));
  }

  @Delete('insumos/:id')
  excluirInsumo(@Param('id') id: string) {
    return this.s.excluirInsumo(id);
  }

  @Get('config/corte-isopor')
  async lerCorte() {
    return { valor: await this.s.valorCorte() };
  }

  @Put('config/corte-isopor')
  salvarCorte(@Body() body: any) {
    return this.s.salvarCorte(validar(z.object({ valor: zn(z.number().min(0)) }), body).valor);
  }

  @Get('produtos')
  listarProdutos() {
    return this.s.listarProdutos();
  }

  @Post('produtos')
  criarProduto(@Body() body: any) {
    return this.s.criarProduto(validar(ProdutoIn, body));
  }

  @Put('produtos/:id')
  editarProduto(@Param('id') id: string, @Body() body: any) {
    return this.s.editarProduto(id, validar(ProdutoIn, body));
  }

  /** Copia a ficha técnica (e, se pedido, a mão de obra) de um produto para outros. Substitui a ficha dos destinos. */
  @Post('produtos/:id/replicar')
  replicarProduto(@Param('id') id: string, @Body() body: any) {
    const b = validar(z.object({ destinos: z.array(z.string().min(1)).min(1), mao_de_obra: z.boolean().default(true) }), body);
    return this.s.replicarFicha(id, b.destinos, b.mao_de_obra);
  }

  @Post('notas/verificar')
  verificarNotas(@Body() body: any) {
    return this.s.verificarNotas(validar(VerificarIn, body));
  }

  @Post('notas/xml')
  guardarXml(@Body() body: any) {
    return this.s.guardarXml(validar(NotaXmlIn, body));
  }

  @Post('notas/importar')
  importarNota(@Body() body: any) {
    return this.s.importarNota(validar(NotaImport, body));
  }

  @Post('baixas')
  registrarBaixa(@Body() body: any) {
    return this.s.registrarBaixa(validar(BaixaIn, body));
  }

  @Delete('baixas/:id')
  excluirBaixa(@Param('id') id: string) {
    return this.s.excluirBaixa(id);
  }

  @Get('resumo')
  resumo(@Query('inicio') inicio?: string, @Query('fim') fim?: string) {
    return this.s.resumo(inicio || undefined, fim || undefined);
  }

  @Get('dashboard')
  dashboard() {
    return this.s.dashboard();
  }

  @Get('movimentacoes')
  movimentacoes(@Query() q: any) {
    return this.s.listarMovimentacoes({ ...q, inicio: q.inicio || undefined, fim: q.fim || undefined, tipo: q.tipo || undefined, insumo_id: q.insumo_id || undefined });
  }
}
