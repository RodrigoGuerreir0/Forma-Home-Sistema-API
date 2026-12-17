import { Body, Controller, Delete, Get, Param, Post, Query, Res } from '@nestjs/common';
import { z } from 'zod';
import JSZip from 'jszip';
import { PrismaService } from '../prisma.service';
import { agora, erro, novoId, validar } from '../common/util';
import { enviarPdf, lerPdf } from '../common/anexos';

const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const ExtratoIn = z.object({
  conta_id: z.string().min(1),
  competencia: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  nome: z.string().trim().min(1).max(255),
  base64: z.string().min(1),
});
const limpo = (s: string) => s.replace(/[\\/:*?"<>|]/g, '-').trim();

/** Extratos bancários em PDF, guardados por conta e por mês. */
@Controller('api/fin/extratos-pdf')
export class ExtratosPdfController {
  constructor(private readonly prisma: PrismaService) {}
  private get db(): any { return this.prisma as any; }

  @Get()
  async listar(@Query('ano') anoQ?: string) {
    const ano = /^\d{4}$/.test(anoQ || '') ? anoQ! : String(new Date().getFullYear());
    const [contas, arquivos, anos] = await Promise.all([
      this.db.contaBancaria.findMany({ orderBy: [{ banco: 'asc' }, { nome: 'asc' }], select: { id: true, nome: true, banco: true, tipo: true } }),
      this.db.extratoPdf.findMany({
        where: { competencia: { startsWith: `${ano}-` } }, orderBy: { criado_em: 'asc' },
        select: { id: true, conta_id: true, competencia: true, nome: true, tamanho: true, criado_em: true },
      }),
      this.db.extratoPdf.findMany({ distinct: ['competencia'], select: { competencia: true } }),
    ]);
    return { ano, contas, arquivos, anos_com_arquivo: [...new Set(anos.map((a: any) => a.competencia.slice(0, 4)))].sort() };
  }

  @Post()
  async enviar(@Body() body: unknown) {
    const b = validar(ExtratoIn, body);
    if (!(await this.db.contaBancaria.findUnique({ where: { id: b.conta_id } }))) throw erro(404, 'Conta bancária não encontrada.');
    const { conteudo, nome } = lerPdf(b.base64, b.nome);
    const doc = { id: novoId(), conta_id: b.conta_id, competencia: b.competencia, nome, tamanho: conteudo.length, criado_em: agora() };
    await this.db.extratoPdf.create({ data: { ...doc, conteudo } });
    return doc;
  }

  /** Todos os extratos de um mês (ou do ano) num .zip, em pastas por conta. */
  @Get('zip')
  async zip(@Query('competencia') comp: string, @Res() res: any) {
    if (!/^\d{4}(-\d{2})?$/.test(comp || '')) throw erro(400, 'Período inválido.');
    const arquivos = await this.db.extratoPdf.findMany({ where: { competencia: { startsWith: comp } }, orderBy: { competencia: 'asc' } });
    if (!arquivos.length) throw erro(404, 'Nenhum extrato neste período.');
    const contas = new Map<string, any>((await this.db.contaBancaria.findMany()).map((c: any) => [c.id, c]));
    const zip = new JSZip();
    const usados = new Set<string>();
    for (const a of arquivos) {
      const c = contas.get(a.conta_id);
      const mes = `${a.competencia} ${MESES[Number(a.competencia.slice(5, 7)) - 1]}`;
      const pasta = comp.length === 4 ? `${mes}/${limpo(c?.nome || 'Conta removida')}` : limpo(c?.nome || 'Conta removida');
      let caminho = `${pasta}/${limpo(a.nome)}`;
      for (let i = 2; usados.has(caminho); i++) caminho = `${pasta}/${limpo(a.nome).replace(/\.pdf$/i, '')} (${i}).pdf`;
      usados.add(caminho);
      zip.file(caminho, Buffer.from(a.conteudo));
    }
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="extratos-bancarios_${comp}.zip"` });
    res.send(buf);
  }

  @Get(':id/arquivo')
  async arquivo(@Param('id') id: string, @Query('baixar') baixar: string, @Res() res: any) {
    const a = await this.db.extratoPdf.findUnique({ where: { id } });
    if (!a) return res.status(404).json({ detail: 'Extrato não encontrado.' });
    enviarPdf(res, a.nome, a.conteudo, !!baixar);
  }

  @Delete(':id')
  async apagar(@Param('id') id: string) {
    const r = await this.db.extratoPdf.deleteMany({ where: { id } });
    if (!r.count) throw erro(404, 'Extrato não encontrado.');
    return { ok: true };
  }
}
