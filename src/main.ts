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
  await app.listen(porta, '127.0.0.1');
  console.log(`API rodando em http://localhost:${porta}/api`);
}
bootstrap();
