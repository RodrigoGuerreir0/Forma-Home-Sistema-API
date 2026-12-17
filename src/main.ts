import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { json, raw, urlencoded } from 'express';
import { AppModule } from './app.module';
import { ErroFilter } from './common/http-exception.filter';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  // extratos e XMLs podem ser grandes
  // XMLs de venda chegam como arquivo puro (zip pode ser grande)
  app.use('/api/vendas/importar', raw({ type: () => true, limit: '600mb' }));
  app.use(json({ limit: '50mb' }));
  app.use(urlencoded({ extended: true, limit: '50mb' }));
  app.useGlobalFilters(new ErroFilter());
  app.enableCors({ origin: true });
  app.enableShutdownHooks();
  const porta = Number(process.env.PORT) || 3001;
  // no servidor escuta em todas as interfaces (0.0.0.0); no computador o INICIAR define HOST=127.0.0.1
  const host = process.env.HOST || '0.0.0.0';
  console.log(`API escutando em ${host}:${porta}`);
  await app.listen(porta, host);
  console.log(`API rodando em http://localhost:${porta}/api`);
}
bootstrap();
