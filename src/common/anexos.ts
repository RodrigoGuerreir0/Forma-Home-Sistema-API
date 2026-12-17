import { z } from 'zod';
import { erro } from './util';

export const TIPOS_ANEXO = ['boleto', 'guia', 'comprovante', 'recibo', 'nota', 'fatura', 'outro'] as const;
export const NOMES_TIPO: Record<string, string> = {
  boleto: 'Boleto', guia: 'Guia', comprovante: 'Comprovante', recibo: 'Recibo', nota: 'Nota fiscal', fatura: 'Fatura', outro: 'Outro',
};
export const AnexoIn = z.object({
  tipo: z.enum(TIPOS_ANEXO).default('outro'),
  nome: z.string().trim().min(1).max(255),
  base64: z.string().min(1),
});
const MAX_ANEXO = 20 * 1024 * 1024; // 20 MB

/** Converte o arquivo recebido e confere se é um PDF de até 20 MB. */
export function lerPdf(base64: string, nome: string) {
  const conteudo = Buffer.from(base64.replace(/^data:[^,]*,/, ''), 'base64');
  if (conteudo.length > MAX_ANEXO) throw erro(400, 'Arquivo grande demais (máximo 20 MB).');
  if (conteudo.subarray(0, 5).toString('latin1') !== '%PDF-') throw erro(400, 'O arquivo precisa ser um PDF.');
  return { conteudo: new Uint8Array(conteudo), nome: nome.toLowerCase().endsWith('.pdf') ? nome : `${nome}.pdf` };
}

/** Envia o PDF para o navegador (abrir ou baixar). */
export function enviarPdf(res: any, nome: string, conteudo: Uint8Array, baixar: boolean) {
  const seguro = nome.replace(/[^\w.\- ]/g, '_');
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${baixar ? 'attachment' : 'inline'}; filename="${seguro}"; filename*=UTF-8''${encodeURIComponent(nome)}`,
  });
  res.send(Buffer.from(conteudo));
}
