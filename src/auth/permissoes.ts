/**
 * Permissões por aba do sistema.
 *
 * Cada aba do site tem uma chave (ex.: 'financeiro.lancamentos'). O administrador marca, na tela de
 * Usuários, o nível de cada usuário em cada aba: sem acesso, só ver, ou ver e editar.
 * Administrador vê e edita tudo.
 *
 * A API confere a permissão em TODA rota pela tabela ROTAS abaixo ("MÉTODO /caminho" -> chaves que
 * liberam a rota). Rota que não está na tabela fica só para administradores: uma rota nova nunca nasce
 * aberta por esquecimento. Ao criar uma rota usada por uma tela, acrescente-a aqui com a(s) aba(s) que
 * a usam (o teste scripts/conferir-permissoes.js avisa se faltar alguma).
 *
 * As chaves precisam bater com src/lib/permissoes.js do site.
 */

export const CHAVES = [
  'dashboard',
  'insumos',
  'produtos',
  'baixa',
  'movimentacoes.lista', 'movimentacoes.cmv',
  'producao.impressoras', 'producao.estoque', 'producao.lancar', 'producao.baixa', 'producao.historico', 'producao.cadastros',
  'vendas.painel', 'vendas.notas', 'vendas.importar',
  'financeiro.visao-geral', 'financeiro.lancamentos', 'financeiro.importar', 'financeiro.extratos-pdf',
  'financeiro.cartoes', 'financeiro.contas-pagar', 'financeiro.boletos', 'financeiro.cadastros',
  'contabilidade.dre', 'contabilidade.balancete', 'contabilidade.conferencia', 'contabilidade.imobilizado',
  'contabilidade.plano', 'contabilidade.abertura',
  'fiscal.notas', 'fiscal.importar-xml', 'fiscal.certificado',
] as const;

export type Chave = (typeof CHAVES)[number];

/** Qualquer usuário logado (ex.: ver o próprio usuário, sair). */
export const LOGADO = 'LOGADO' as const;

/**
 * Rota da API -> abas que liberam a rota. [] = só administrador.
 * Montada a partir das chamadas que cada tela faz (levantamento automático + revisão à mão):
 * escrita em cadastros compartilhados (insumos, produtos, contas bancárias) fica só na aba dona.
 */
export const ROTAS: Record<string, readonly Chave[] | typeof LOGADO> = {

  // src/auth/auth.controller.ts
  'GET /api/auth/eu': LOGADO,
  'POST /api/auth/sair': LOGADO,
  'GET /api/usuarios': [],
  'POST /api/usuarios': [],
  'PUT /api/usuarios/:id': [],
  'DELETE /api/usuarios/:id': [],

  // src/boletos/boletos.controller.ts
  'GET /api/boletos': ['financeiro.boletos'],
  'POST /api/boletos/importar': ['financeiro.boletos'],
  'POST /api/boletos/ler-linha': ['financeiro.boletos'],
  'POST /api/boletos': ['financeiro.boletos'],
  'POST /api/boletos/:id/lancar': ['financeiro.boletos'],
  'POST /api/boletos/:id/vincular': ['financeiro.boletos'],
  'POST /api/boletos/:id/ignorar': ['financeiro.boletos'],
  'POST /api/boletos/:id/restaurar': ['financeiro.boletos'],

  // src/cartoes/cartao-extrato.ts
  'GET /api/fin/cartoes/:id/extrato': ['financeiro.cartoes'],
  'POST /api/fin/cartoes/:id/extrato/verificar': ['financeiro.cartoes'],
  'POST /api/fin/cartoes/:id/extrato/importar': ['financeiro.cartoes'],
  'GET /api/fin/cartoes/:id/extrato/importacoes': ['financeiro.cartoes'],
  'DELETE /api/fin/cartoes/extrato/importacoes/:imp': ['financeiro.cartoes'],
  'POST /api/fin/cartoes/extrato/importacoes/:imp/mover': ['financeiro.cartoes'],
  'POST /api/fin/cartoes/:id/extrato/manual': ['financeiro.cartoes'],
  'PUT /api/fin/cartoes/extrato/:lid': ['financeiro.cartoes'],
  'DELETE /api/fin/cartoes/extrato/:lid': ['financeiro.cartoes'],
  'GET /api/fin/cartoes/lanc/:lid/anexos': ['financeiro.cartoes'],
  'POST /api/fin/cartoes/lanc/:lid/anexos': ['financeiro.cartoes'],
  'GET /api/fin/cartoes/anexos/:aid': ['financeiro.cartoes'],
  'DELETE /api/fin/cartoes/anexos/:aid': ['financeiro.cartoes'],
  'GET /api/fin/cartoes/lanc/:lid/fiscais': ['financeiro.cartoes'],
  'PUT /api/fin/cartoes/lanc/:lid/docs-fiscais': ['financeiro.cartoes'],
  'GET /api/fin/cartoes/:id/extrato/exportar.xlsx': ['financeiro.cartoes'],
  'GET /api/fin/cartoes/:id/extrato/exportar.zip': ['financeiro.cartoes'],

  // src/cartoes/cartoes.controller.ts
  'GET /api/fin/cartoes': ['financeiro.cartoes'],
  'POST /api/fin/cartoes': ['financeiro.cartoes'],
  'PUT /api/fin/cartoes/:id': ['financeiro.cartoes'],
  'DELETE /api/fin/cartoes/:id': ['financeiro.cartoes'],
  'GET /api/fin/cartoes/:id/compras': ['financeiro.cartoes'],
  'POST /api/fin/cartoes/:id/compras': ['financeiro.cartoes'],
  'DELETE /api/fin/cartoes/compras/:compraId': ['financeiro.cartoes'],
  'GET /api/fin/cartoes/:id/faturas': ['financeiro.cartoes'],
  'POST /api/fin/cartoes/:id/faturas/:comp/pagar': ['financeiro.cartoes'],
  'GET /api/fin/cartoes/:id/faturas/:comp/saidas': ['financeiro.cartoes'],
  'POST /api/fin/cartoes/:id/faturas/:comp/vincular': ['financeiro.cartoes'],
  'DELETE /api/fin/cartoes/:id/faturas/:comp/vincular': ['financeiro.cartoes'],

  // src/contabil/contabil.controller.ts
  'GET /api/contabil/balancete': ['contabilidade.balancete', 'contabilidade.abertura'],
  'GET /api/contabil/dre': ['contabilidade.dre'],
  'GET /api/contabil/razao': ['contabilidade.balancete'],
  'GET /api/contabil/plano': ['contabilidade.plano'],
  'PUT /api/contabil/mapa/:categoria': ['contabilidade.plano'],
  'GET /api/contabil/config': ['contabilidade.abertura'],
  'PUT /api/contabil/config': ['contabilidade.abertura'],
  'POST /api/contabil/abertura': ['contabilidade.abertura'],
  'DELETE /api/contabil/abertura/:id': ['contabilidade.abertura'],
  'GET /api/contabil/conferencia': ['contabilidade.conferencia'],
  'GET /api/contabil/exportar.xlsx': ['contabilidade.balancete', 'contabilidade.conferencia', 'contabilidade.dre', 'contabilidade.imobilizado'],

  // src/contabil/imobilizado.ts
  'GET /api/contabil/imobilizado': ['contabilidade.imobilizado'],
  'POST /api/contabil/imobilizado': ['contabilidade.imobilizado'],
  'PUT /api/contabil/imobilizado/:id': ['contabilidade.imobilizado'],
  'POST /api/contabil/imobilizado/:id/baixa': ['contabilidade.imobilizado'],
  'DELETE /api/contabil/imobilizado/:id/baixa': ['contabilidade.imobilizado'],
  'GET /api/contabil/imobilizado/:id/anexos': ['contabilidade.imobilizado'],
  'POST /api/contabil/imobilizado/:id/anexos': ['contabilidade.imobilizado'],
  'GET /api/contabil/imobilizado/anexos/:aid': ['contabilidade.imobilizado'],
  'DELETE /api/contabil/imobilizado/anexos/:aid': ['contabilidade.imobilizado'],
  'DELETE /api/contabil/imobilizado/:id': ['contabilidade.imobilizado'],
  'GET /api/contabil/imobilizado/exportar.xlsx': ['contabilidade.imobilizado'],

  // src/contas-pagar/contas-pagar.controller.ts
  'GET /api/fin/contas-pagar': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'GET /api/fin/contas-pagar/resumo': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'POST /api/fin/contas-pagar': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'PUT /api/fin/contas-pagar/:cid': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'DELETE /api/fin/contas-pagar/:cid': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'POST /api/fin/contas-pagar/:cid/pagar': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'POST /api/fin/contas-pagar/:cid/desfazer': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'GET /api/fin/contas-pagar/:cid/saidas': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'POST /api/fin/contas-pagar/:cid/vincular': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'DELETE /api/fin/contas-pagar/:cid/vincular': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'GET /api/fin/contas-pagar/:cid/anexos': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'POST /api/fin/contas-pagar/:cid/anexos': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'GET /api/fin/contas-pagar/anexos/:id': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'DELETE /api/fin/contas-pagar/anexos/:id': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'GET /api/fin/contas-pagar/recorrencias/lista': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],
  'POST /api/fin/contas-pagar/recorrencias/:rid/:acao': ['financeiro.boletos', 'financeiro.contas-pagar', 'financeiro.lancamentos'],

  // src/estoque/estoque-vendas.ts
  'GET /api/estoque-vendas': ['produtos'],
  'PUT /api/estoque-vendas/inicio': ['produtos'],
  'POST /api/estoque-vendas/processar': [],
  'GET /api/estoque-vendas/skus': ['produtos'],
  'PUT /api/estoque-vendas/skus/:codigo': ['produtos'],
  'GET /api/estoque-vendas/devolucoes/:id': ['produtos'],
  'POST /api/estoque-vendas/devolucoes/:id': ['produtos'],
  'POST /api/estoque-vendas/devolucoes/:id/desfazer': ['produtos'],

  // src/estoque/estoque.controller.ts
  'GET /api/me': [],
  'GET /api/insumos': ['baixa', 'fiscal.importar-xml', 'insumos', 'movimentacoes.lista', 'produtos'],
  'POST /api/insumos': ['insumos'],
  'PUT /api/insumos/:id': ['insumos'],
  'DELETE /api/insumos/:id': ['insumos'],
  'GET /api/config/corte-isopor': ['produtos'],
  'PUT /api/config/corte-isopor': ['produtos'],
  'GET /api/produtos': ['baixa', 'produtos'],
  'POST /api/produtos': ['produtos'],
  'PUT /api/produtos/:id': ['produtos'],
  'POST /api/produtos/:id/replicar': ['produtos'],
  'POST /api/notas/verificar': ['fiscal.importar-xml'],
  'POST /api/notas/xml': ['fiscal.importar-xml'],
  'POST /api/notas/importar': ['fiscal.importar-xml'],
  'POST /api/baixas': ['baixa'],
  'DELETE /api/baixas/:id': ['movimentacoes.lista'],
  'GET /api/resumo': [],
  'GET /api/dashboard': [],
  'GET /api/movimentacoes': ['insumos', 'movimentacoes.lista'],

  // src/estoque/relatorios.ts
  'GET /api/movimentacoes/operacoes': ['movimentacoes.lista'],
  'GET /api/cmv/painel': ['movimentacoes.cmv'],
  'GET /api/relatorios/estoque.xlsx': ['movimentacoes.cmv', 'movimentacoes.lista'],

  // src/financeiro/extratos-pdf.controller.ts
  'GET /api/fin/extratos-pdf': ['financeiro.extratos-pdf'],
  'POST /api/fin/extratos-pdf': ['financeiro.extratos-pdf'],
  'GET /api/fin/extratos-pdf/zip': ['financeiro.extratos-pdf'],
  'GET /api/fin/extratos-pdf/:id/arquivo': ['financeiro.extratos-pdf'],
  'DELETE /api/fin/extratos-pdf/:id': ['financeiro.extratos-pdf'],

  // src/financeiro/financeiro.controller.ts
  'GET /api/fin/bancos': ['financeiro.cadastros', 'financeiro.cartoes'],
  'GET /api/fin/contas': ['financeiro.cadastros', 'financeiro.contas-pagar', 'financeiro.importar', 'financeiro.lancamentos'],
  'POST /api/fin/contas': ['financeiro.cadastros'],
  'PUT /api/fin/contas/:id': ['financeiro.cadastros'],
  'GET /api/fin/categorias': ['financeiro.boletos', 'financeiro.cadastros', 'financeiro.cartoes', 'financeiro.contas-pagar', 'financeiro.importar', 'financeiro.lancamentos'],
  'POST /api/fin/categorias': ['financeiro.boletos', 'financeiro.cadastros', 'financeiro.cartoes', 'financeiro.contas-pagar', 'financeiro.importar', 'financeiro.lancamentos'],
  'PUT /api/fin/categorias/:id': ['financeiro.cadastros'],
  'DELETE /api/fin/categorias/:id': ['financeiro.cadastros'],
  'POST /api/fin/extrato/verificar': ['financeiro.importar'],
  'POST /api/fin/extrato/importar': ['financeiro.importar'],
  'POST /api/fin/lancamentos/manual': ['financeiro.lancamentos'],
  'PUT /api/fin/lancamentos/:id/manual': ['financeiro.lancamentos'],
  'GET /api/fin/lancamentos': ['financeiro.lancamentos'],
  'GET /api/fin/transferencias/destino': ['financeiro.lancamentos'],
  'GET /api/fin/transferencias/revisao': ['financeiro.lancamentos'],
  'POST /api/fin/transferencias/aplicar': ['financeiro.lancamentos'],
  'GET /api/fin/lancamentos/saldo': ['financeiro.lancamentos'],
  'POST /api/fin/lancamentos/categoria-lote': ['financeiro.lancamentos'],
  'PATCH /api/fin/lancamentos/:id': ['financeiro.lancamentos'],
  'POST /api/fin/lancamentos/:id/lembrar-categoria': ['financeiro.lancamentos'],
  'POST /api/fin/aplicacoes/confirmar': ['financeiro.lancamentos'],
  'DELETE /api/fin/lancamentos/:id/transferencia': ['financeiro.lancamentos'],
  'DELETE /api/fin/lancamentos/:id': ['financeiro.lancamentos'],
  'PUT /api/fin/lancamentos/:id/vinculos': ['financeiro.lancamentos'],
  'GET /api/fin/lancamentos/:id/anexos': ['financeiro.lancamentos'],
  'POST /api/fin/lancamentos/:id/anexos': ['financeiro.lancamentos'],
  'GET /api/fin/lancamentos/anexos/:anexoId': ['financeiro.lancamentos'],
  'DELETE /api/fin/lancamentos/anexos/:anexoId': ['financeiro.lancamentos'],
  'GET /api/fin/lancamentos/:id/sugestoes': ['financeiro.lancamentos'],
  'GET /api/fin/lancamentos/:id/fiscais-disponiveis': ['financeiro.lancamentos'],
  'PUT /api/fin/lancamentos/:id/docs-fiscais': ['financeiro.lancamentos'],
  'GET /api/fin/notas': ['financeiro.lancamentos'],
  'POST /api/fin/notas/:id/quitar': ['financeiro.visao-geral'],
  'DELETE /api/fin/notas/:id/quitar': ['financeiro.visao-geral'],
  'GET /api/fin/frete/notas': ['financeiro.lancamentos'],
  'PUT /api/fin/lancamentos/:id/frete': ['financeiro.lancamentos'],
  'DELETE /api/fin/lancamentos/:id/frete': ['financeiro.lancamentos'],
  'GET /api/fin/dashboard': ['financeiro.visao-geral'],
  // src/financeiro/saldos-ate.ts
  'GET /api/fin/saldos': ['financeiro.visao-geral'],
  'GET /api/fin/relatorio.xlsx': [],
  'GET /api/fin/relatorio.zip': ['financeiro.lancamentos'],
  'GET /api/fin/devolucoes': ['financeiro.lancamentos'],
  'POST /api/fin/devolucoes/:id/vincular': ['financeiro.lancamentos'],
  'DELETE /api/fin/devolucoes/:id/vincular': ['financeiro.lancamentos'],

  // src/fiscal/fiscal.controller.ts
  'GET /api/fiscal/certificado': ['fiscal.certificado', 'fiscal.notas'],
  'POST /api/fiscal/certificado': ['fiscal.certificado', 'fiscal.notas'],
  'DELETE /api/fiscal/certificado': ['fiscal.certificado', 'fiscal.notas'],
  'GET /api/fiscal/status': ['fiscal.notas'],
  'POST /api/fiscal/nfse/reler': [],
  'POST /api/fiscal/sincronizar': ['fiscal.notas'],
  'GET /api/fiscal/documentos-exportar.zip': ['fiscal.notas'],
  'GET /api/fiscal/documentos': ['fiscal.notas'],
  'GET /api/fiscal/documentos/:id/xml': ['fiscal.importar-xml', 'fiscal.notas'],
  'GET /api/fiscal/documentos/:id/pdf': ['fiscal.notas'],
  'GET /api/fiscal/documentos/:id/espelho': ['fiscal.notas'],
  'POST /api/fiscal/documentos/:id/ciencia': ['financeiro.lancamentos', 'fiscal.notas'],

  // src/importacao/importacao.controller.ts
  'GET /api/importacao/status': [],
  'POST /api/importacao/antigo-arquivo': [],
  'POST /api/importacao/antigo': [],

  // src/painel.controller.ts
  'GET /api/painel': ['dashboard'],

  // src/producao/impressoes.controller.ts
  'GET /api/producao/painel': ['producao.impressoras'],
  'GET /api/producao/impressoes': ['producao.impressoras'],
  'POST /api/producao/impressoes/:id/lancar': ['producao.impressoras'],
  'POST /api/producao/impressoes/:id/ignorar': ['producao.impressoras'],
  'POST /api/producao/impressoes/:id/reabrir': ['producao.impressoras'],
  'PUT /api/producao/integracao/vincular': ['producao.impressoras'],
  'GET /api/producao/regras-impressao': ['producao.cadastros'],
  'POST /api/producao/regras-impressao/:id/apagar': ['producao.cadastros'],

  // src/producao/producao.controller.ts
  'GET /api/producao/cadastros': ['producao.baixa', 'producao.cadastros', 'producao.impressoras', 'producao.lancar'],
  'POST /api/producao/cadastros/:tabela': ['producao.cadastros'],
  'PUT /api/producao/cadastros/:tabela/:id': ['producao.cadastros'],
  'DELETE /api/producao/cadastros/:tabela/:id': ['producao.cadastros'],
  'GET /api/producao/estoque': ['producao.baixa', 'producao.estoque'],
  'POST /api/producao/entradas': ['producao.baixa', 'producao.lancar'],
  'POST /api/producao/baixas': ['producao.baixa'],
  'GET /api/producao/movimentos': ['producao.baixa', 'producao.historico', 'producao.lancar'],
  'DELETE /api/producao/movimentos/:id': ['producao.historico'],

  // src/vendas/vendas.controller.ts
  'POST /api/vendas/importar': ['vendas.importar'],
  'PUT /api/vendas/canal-lote': ['vendas.notas'],
  'GET /api/vendas/resumo': ['vendas.painel'],
  'GET /api/vendas/notas': ['vendas.notas'],
  'GET /api/vendas/notas/:id/xml': ['vendas.notas'],
  'GET /api/vendas/canais': ['vendas.notas'],
  'PUT /api/vendas/canais/:cnpj': ['vendas.notas'],
  'GET /api/vendas/exportar.zip': ['vendas.notas'],
};

/**
 * Nível de acesso numa aba: 'ver' (só consulta) ou 'editar' (consulta e altera).
 * Rota GET é consulta; qualquer outro método (POST, PUT, PATCH, DELETE) altera algo e exige 'editar'.
 */
export const NIVEIS = ['ver', 'editar'] as const;
export type Nivel = (typeof NIVEIS)[number];

/** O que o usuário pode fazer: abas que vê (inclui as que edita) e abas que edita. */
export interface Acesso { ver: string[]; editar: string[] }

const ehChave = (c: any): c is Chave => (CHAVES as readonly string[]).includes(c);

/** Rota está liberada para este acesso? Consulta (GET) pede 'ver'; o resto pede 'editar'. */
export function rotaLiberada(chaveRota: string, acesso: Acesso): boolean {
  const regra = ROTAS[chaveRota];
  if (regra === undefined) return false;
  if (regra === LOGADO) return true;
  const lista = chaveRota.startsWith('GET ') ? acesso.ver : acesso.editar;
  return regra.some((c) => lista.includes(c));
}

/**
 * Lê o acesso gravado no usuário (texto JSON).
 * Formato atual: { "insumos": "ver", "produtos": "editar" }.
 * Formato antigo (lista de abas, de antes dos níveis): cada aba da lista vale como 'editar',
 * que era o que ela liberava. Chaves que não existem mais e níveis desconhecidos são descartados.
 */
export function acessoDoUsuario(u: { papel: string; permissoes?: string | null }): Acesso {
  if (u.papel === 'admin') return { ver: [...CHAVES], editar: [...CHAVES] };
  let bruto: any;
  try {
    bruto = JSON.parse(u.permissoes || '{}');
  } catch {
    return { ver: [], editar: [] };
  }
  const mapa: Record<string, Nivel> = {};
  if (Array.isArray(bruto)) {
    for (const c of bruto) if (ehChave(c)) mapa[c] = 'editar';
  } else if (bruto && typeof bruto === 'object') {
    for (const [c, n] of Object.entries(bruto)) if (ehChave(c) && (NIVEIS as readonly any[]).includes(n)) mapa[c] = n as Nivel;
  }
  const ver = CHAVES.filter((c) => mapa[c]);
  const editar = CHAVES.filter((c) => mapa[c] === 'editar');
  return { ver, editar };
}

/** Texto a gravar no usuário. Toda aba editável também é visível. Administrador: null (tem tudo). */
export function gravarAcesso(papel: string, ver: readonly string[], editar: readonly string[]): string | null {
  if (papel === 'admin') return null;
  const mapa: Record<string, Nivel> = {};
  for (const c of CHAVES) {
    if (editar.includes(c)) mapa[c] = 'editar';
    else if (ver.includes(c)) mapa[c] = 'ver';
  }
  return JSON.stringify(mapa);
}
