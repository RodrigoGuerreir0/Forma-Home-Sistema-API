import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';

/** Devolve os erros no formato { detail: ... } que o front espera. */
@Catch()
export class ErroFilter implements ExceptionFilter {
  private readonly logger = new Logger('Erro');

  catch(exception: any, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const r: any = exception.getResponse();
      let detail: any;
      if (typeof r === 'string') detail = r;
      else if (r && r.detail !== undefined) detail = r.detail;
      else if (r && typeof r.message === 'string') detail = r.message;
      else if (r && Array.isArray(r.message)) detail = r.message;
      else detail = exception.message;
      res.status(status).json({ detail });
      return;
    }
    if (exception?.type === 'entity.too.large') {
      res.status(413).json({ detail: 'Arquivo grande demais.' });
      return;
    }
    this.logger.error(exception?.message || exception, exception?.stack);
    res.status(500).json({ detail: 'Erro interno no servidor. Tente novamente.' });
  }
}
