import { Controller, Get } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { Publico } from './auth/auth.guard';

/** Endereço simples para conferir se a API e o banco estão no ar. */
@Publico()
@Controller('api/saude')
export class SaudeController {
  constructor(private readonly db: PrismaService) {}

  @Get()
  async saude() {
    await this.db.$queryRaw`SELECT 1`;
    return { ok: true, banco: 'conectado' };
  }
}
