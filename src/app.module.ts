import { Module } from '@nestjs/common';
import { PrismaModule } from './prisma.service';
import { EstoqueController } from './estoque/estoque.controller';
import { EstoqueService } from './estoque/estoque.service';
import { FinanceiroController } from './financeiro/financeiro.controller';
import { FinanceiroService } from './financeiro/financeiro.service';
import { CartoesController } from './cartoes/cartoes.controller';
import { CartaoExtratoController } from './cartoes/cartao-extrato';
import { ContasPagarController } from './contas-pagar/contas-pagar.controller';
import { SaudeController } from './saude.controller';
import { ImportacaoController } from './importacao/importacao.controller';
import { FiscalController } from './fiscal/fiscal.controller';
import { PainelController } from './painel.controller';
import { BoletosController } from './boletos/boletos.controller';
import { ProducaoController } from './producao/producao.controller';
import { ImpressoesController } from './producao/impressoes.controller';
import { VendasController } from './vendas/vendas.controller';
import { EstoqueVendasController, EstoqueVendasService } from './estoque/estoque-vendas';
import { RelatoriosController } from './estoque/relatorios';
import { ExtratosPdfController } from './financeiro/extratos-pdf.controller';
import { ContabilController } from './contabil/contabil.controller';
import { ImobilizadoController } from './contabil/imobilizado';

@Module({
  imports: [PrismaModule],
  controllers: [SaudeController, EstoqueController, CartaoExtratoController, CartoesController, ContasPagarController, FinanceiroController, ImportacaoController, FiscalController, PainelController, BoletosController, ProducaoController, ImpressoesController, VendasController, EstoqueVendasController, RelatoriosController, ExtratosPdfController, ImobilizadoController, ContabilController],
  providers: [EstoqueService, FinanceiroService, EstoqueVendasService],
})
export class AppModule {}
