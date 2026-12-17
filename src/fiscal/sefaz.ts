/**
 * Comunicação com a SEFAZ (NF-e) e com o Ambiente de Dados Nacional (NFS-e),
 * usando o certificado digital A1 da empresa.
 */
import * as https from 'https';
import { createSign, createHash, createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import forge from 'node-forge';
import { XMLParser } from 'fast-xml-parser';

export const URL_DIST_NFE = 'https://www1.nfe.fazenda.gov.br/NFeDistribuicaoDFe/NFeDistribuicaoDFe.asmx';
export const URL_EVENTO_NFE = 'https://www.nfe.fazenda.gov.br/NFeRecepcaoEvento4/NFeRecepcaoEvento4.asmx';
export const URL_ADN = 'https://adn.nfse.gov.br';

export const CODIGO_UF: Record<string, string> = {
  RO: '11', AC: '12', AM: '13', RR: '14', PA: '15', AP: '16', TO: '17', MA: '21', PI: '22', CE: '23', RN: '24', PB: '25', PE: '26',
  AL: '27', SE: '28', BA: '29', MG: '31', ES: '32', RJ: '33', SP: '35', PR: '41', SC: '42', RS: '43', MS: '50', MT: '51', GO: '52', DF: '53',
};

export const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true, parseTagValue: false, trimValues: true });

// ---------- registro (para descobrir problemas) ----------
const PASTA_LOGS = join(process.cwd(), '..', 'logs');
export function registrar(texto: string) {
  try {
    if (!existsSync(PASTA_LOGS)) mkdirSync(PASTA_LOGS, { recursive: true });
    appendFileSync(join(PASTA_LOGS, 'fiscal.log'), `[${new Date().toISOString()}] ${texto.slice(0, 20000)}\n`);
  } catch {}
}

// ---------- senha do certificado guardada cifrada ----------
function chaveLocal(): Buffer {
  // no servidor: variável de ambiente SEGREDO_LOCAL (mesmo conteúdo do arquivo .segredo-local daqui)
  if (process.env.SEGREDO_LOCAL && /^[0-9a-f]{64}$/i.test(process.env.SEGREDO_LOCAL.trim())) return Buffer.from(process.env.SEGREDO_LOCAL.trim(), 'hex');
  const arq = join(process.cwd(), '.segredo-local');
  if (!existsSync(arq)) writeFileSync(arq, randomBytes(32).toString('hex'));
  return Buffer.from(readFileSync(arq, 'utf-8').trim(), 'hex');
}
export function cifrar(texto: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', chaveLocal(), iv);
  const dados = Buffer.concat([c.update(texto, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), dados].map((b) => b.toString('base64')).join('.');
}
export function decifrar(texto: string): string {
  const [iv, tag, dados] = texto.split('.').map((x) => Buffer.from(x, 'base64'));
  const d = createDecipheriv('aes-256-gcm', chaveLocal(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(dados), d.final()]).toString('utf8');
}

// ---------- certificado ----------
export interface Certificado { pfx: Buffer; senha: string; keyPem: string; certPem: string; cadeiaPem: string; cnpj: string; titular: string; validade: string }

export function abrirCertificado(pfx: Buffer, senha: string): Certificado {
  let p12: forge.pkcs12.Pkcs12Pfx;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfx.toString('binary')));
    p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, senha);
  } catch {
    throw new Error('Não foi possível abrir o certificado. Confira o arquivo e a senha.');
  }
  const chaves = [
    ...(p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || []),
    ...(p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || []),
  ];
  const certs = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || [];
  const key = chaves.find((b) => b.key)?.key;
  if (!key || !certs.length) throw new Error('O arquivo não tem o certificado e a chave privada.');
  // certificado da empresa = o que combina com a chave privada
  const pub = forge.pki.setRsaPublicKey((key as any).n, (key as any).e);
  const bag = certs.find((b) => b.cert && forge.pki.publicKeyToPem(b.cert.publicKey) === forge.pki.publicKeyToPem(pub)) || certs[0];
  const cert = bag.cert!;
  const cn = String(cert.subject.getField('CN')?.value || '');
  let cnpj = (cn.match(/:(\d{14})\b/) || cn.match(/\b(\d{14})\b/) || [])[1] || '';
  if (!cnpj) {
    const san: any = cert.getExtension('subjectAltName');
    const raw = JSON.stringify(san || {});
    cnpj = (raw.match(/\d{14}/) || [])[0] || '';
  }
  // certificado da empresa primeiro e depois os intermediários (ajuda o servidor a validar)
  const outros = certs.filter((b) => b.cert && b !== bag).map((b) => forge.pki.certificateToPem(b.cert!));
  return {
    pfx, senha, keyPem: forge.pki.privateKeyToPem(key), certPem: forge.pki.certificateToPem(cert),
    cadeiaPem: [forge.pki.certificateToPem(cert), ...outros].join('\n'), cnpj,
    titular: cn.split(':')[0].trim() || cn, validade: cert.validity.notAfter.toISOString(),
  };
}

// ---------- HTTPS com certificado do cliente ----------
const ERROS_CADEIA = new Set(['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_UNTRUSTED', 'DEPTH_ZERO_SELF_SIGNED_CERT']);

function pedido(url: string, cert: Certificado, opts: { method?: string; headers?: Record<string, string>; body?: string }, verificar: boolean): Promise<{ status: number; corpo: Buffer; tipo: string }> {
  return new Promise((ok, falha) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: opts.method || 'GET', headers: opts.headers || {},
      key: cert.keyPem, cert: cert.cadeiaPem, minVersion: 'TLSv1.2', rejectUnauthorized: verificar, timeout: 60000,
    }, (res) => {
      const partes: Buffer[] = [];
      res.on('data', (d) => partes.push(d));
      res.on('end', () => ok({ status: res.statusCode || 0, corpo: Buffer.concat(partes), tipo: String(res.headers['content-type'] || '') }));
    });
    req.on('timeout', () => req.destroy(new Error('Tempo esgotado ao falar com o servidor do governo')));
    req.on('error', falha);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** Faz o pedido; se o Windows não reconhecer a cadeia ICP-Brasil do servidor do governo, repete sem checar a cadeia. */
export async function requisitar(url: string, cert: Certificado, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const host = new URL(url).hostname;
  try {
    try {
      return await pedido(url, cert, opts, true);
    } catch (e: any) {
      if (ERROS_CADEIA.has(e?.code) && (host.endsWith('.fazenda.gov.br') || host.endsWith('.nfse.gov.br'))) {
        registrar(`Cadeia do certificado do servidor ${host} não reconhecida (${e.code}); repetindo sem verificar a cadeia.`);
        return await pedido(url, cert, opts, false);
      }
      throw e;
    }
  } catch (e: any) {
    registrar(`Falha de conexão com ${host}: ${e?.code || ''} ${e?.message || e}`);
    if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|Tempo esgotado/i.test(`${e?.code} ${e?.message}`)) {
      throw new Error('Não foi possível conectar ao servidor do governo. Confira a internet e tente de novo.');
    }
    if (/SSL|TLS|ECONNRESET|socket hang up|certificate/i.test(`${e?.code} ${e?.message}`)) {
      throw new Error('O servidor do governo recusou a conexão com o certificado. Confira se é o e-CNPJ A1 da empresa e se está válido.');
    }
    throw e;
  }
}

export const descompactar = (b64: string) => gunzipSync(Buffer.from(b64, 'base64')).toString('utf-8');

// ---------- NF-e: distribuição de documentos ----------
export async function distribuicaoNFe(cert: Certificado, uf: string, consulta: { ultNSU?: string; chave?: string }) {
  const corpo = consulta.chave
    ? `<consChNFe><chNFe>${consulta.chave}</chNFe></consChNFe>`
    : `<distNSU><ultNSU>${(consulta.ultNSU || '0').padStart(15, '0')}</ultNSU></distNSU>`;
  const xml = '<?xml version="1.0" encoding="utf-8"?>' +
    '<soap12:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">' +
    '<soap12:Body><nfeDistDFeInteresse xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/NFeDistribuicaoDFe"><nfeDadosMsg>' +
    `<distDFeInt xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.01"><tpAmb>1</tpAmb><cUFAutor>${CODIGO_UF[uf] || '35'}</cUFAutor><CNPJ>${cert.cnpj}</CNPJ>${corpo}</distDFeInt>` +
    '</nfeDadosMsg></nfeDistDFeInteresse></soap12:Body></soap12:Envelope>';
  const r = await requisitar(URL_DIST_NFE, cert, {
    method: 'POST', body: xml,
    headers: { 'Content-Type': 'application/soap+xml; charset=utf-8; action="http://www.portalfiscal.inf.br/nfe/wsdl/NFeDistribuicaoDFe/nfeDistDFeInteresse"' },
  });
  const texto = r.corpo.toString('utf-8');
  if (r.status !== 200) {
    registrar(`NF-e distribuição HTTP ${r.status}: ${texto}`);
    throw new Error(r.status === 403
      ? 'A SEFAZ recusou o certificado (HTTP 403). Confira se é o e-CNPJ A1 da empresa e se está válido.'
      : `A SEFAZ respondeu com erro (HTTP ${r.status}). Tente de novo mais tarde.`);
  }
  const j = parser.parse(texto);
  const ret = j?.Envelope?.Body?.nfeDistDFeInteresseResponse?.nfeDistDFeInteresseResult?.retDistDFeInt;
  if (!ret) {
    registrar(`NF-e distribuição resposta inesperada: ${texto}`);
    throw new Error('Resposta inesperada da SEFAZ.');
  }
  const docs = ret.loteDistDFeInt?.docZip;
  const lista = (Array.isArray(docs) ? docs : docs ? [docs] : []).map((d: any) => ({
    nsu: String(d['@_NSU'] || ''), schema: String(d['@_schema'] || ''), xml: descompactar(String(d['#text'] || d)),
  }));
  return { cStat: String(ret.cStat), xMotivo: String(ret.xMotivo || ''), ultNSU: String(ret.ultNSU || ''), maxNSU: String(ret.maxNSU || ''), docs: lista };
}

// ---------- NF-e: manifestação "Ciência da Operação" (assinada) ----------
function agoraSP(): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}-03:00`;
}

const DESC_EVENTO: Record<string, string> = { '210210': 'Ciencia da Operacao', '210200': 'Confirmacao da Operacao' };

/** Manifestação do destinatário: 210210 = Ciência da Operação, 210200 = Confirmação da Operação. */
export async function cienciaOperacao(cert: Certificado, chave: string, tpEvento = '210210') {
  const id = `ID${tpEvento}${chave}01`;
  const inf = `<infEvento Id="${id}"><cOrgao>91</cOrgao><tpAmb>1</tpAmb><CNPJ>${cert.cnpj}</CNPJ><chNFe>${chave}</chNFe>` +
    `<dhEvento>${agoraSP()}</dhEvento><tpEvento>${tpEvento}</tpEvento><nSeqEvento>1</nSeqEvento><verEvento>1.00</verEvento>` +
    `<detEvento versao="1.00"><descEvento>${DESC_EVENTO[tpEvento]}</descEvento></detEvento></infEvento>`;
  // forma canônica (C14N) do infEvento herda o namespace da NF-e
  const canon = inf.replace('<infEvento Id=', '<infEvento xmlns="http://www.portalfiscal.inf.br/nfe" Id=');
  const digest = createHash('sha1').update(canon, 'utf8').digest('base64');
  const signedInfo = '<SignedInfo xmlns="http://www.w3.org/2000/09/xmldsig#">' +
    '<CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"></CanonicalizationMethod>' +
    '<SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#rsa-sha1"></SignatureMethod>' +
    `<Reference URI="#${id}"><Transforms><Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></Transform>` +
    '<Transform Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"></Transform></Transforms>' +
    `<DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha1"></DigestMethod><DigestValue>${digest}</DigestValue></Reference></SignedInfo>`;
  const assinatura = createSign('RSA-SHA1').update(signedInfo, 'utf8').sign(cert.keyPem, 'base64');
  const certB64 = cert.certPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const signature = `<Signature xmlns="http://www.w3.org/2000/09/xmldsig#">${signedInfo.replace(' xmlns="http://www.w3.org/2000/09/xmldsig#"', '')}` +
    `<SignatureValue>${assinatura}</SignatureValue><KeyInfo><X509Data><X509Certificate>${certB64}</X509Certificate></X509Data></KeyInfo></Signature>`;
  const env = `<envEvento xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.00"><idLote>${Date.now().toString().slice(-15)}</idLote>` +
    `<evento versao="1.00">${inf}${signature}</evento></envEvento>`;
  const soap = '<?xml version="1.0" encoding="utf-8"?><soap12:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">' +
    `<soap12:Body><nfeDadosMsg xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/NFeRecepcaoEvento4">${env}</nfeDadosMsg></soap12:Body></soap12:Envelope>`;
  const r = await requisitar(URL_EVENTO_NFE, cert, {
    method: 'POST', body: soap,
    headers: { 'Content-Type': 'application/soap+xml; charset=utf-8; action="http://www.portalfiscal.inf.br/nfe/wsdl/NFeRecepcaoEvento4/nfeRecepcaoEvento"' },
  });
  const texto = r.corpo.toString('utf-8');
  const j = parser.parse(texto);
  // o nome do elemento de resposta varia (nfeResultMsg / nfeRecepcaoEventoNFResult): procura o retEnvEvento dentro do Body
  const corpo = j?.Envelope?.Body || {};
  const ret = Object.values<any>(corpo).map((x) => x?.retEnvEvento).find(Boolean) || corpo.retEnvEvento;
  if (!ret) {
    registrar(`Manifestação resposta inesperada (HTTP ${r.status}): ${texto}`);
    throw new Error('Resposta inesperada da SEFAZ na manifestação.');
  }
  const ev = (Array.isArray(ret.retEvento) ? ret.retEvento[0] : ret.retEvento)?.infEvento || {};
  return { cStatLote: String(ret.cStat), cStat: String(ev.cStat || ret.cStat), xMotivo: String(ev.xMotivo || ret.xMotivo || '') };
}

// ---------- NFS-e: Ambiente de Dados Nacional ----------
export async function distribuicaoNFSe(cert: Certificado, nsu: number) {
  const url = `${URL_ADN}/contribuintes/DFe/${nsu}?cnpjConsulta=${cert.cnpj}&lote=true`;
  const r = await requisitar(url, cert, { headers: { Accept: 'application/json' } });
  const texto = r.corpo.toString('utf-8');
  if (r.status === 404) return { status: 'NENHUM_DOCUMENTO_LOCALIZADO', docs: [] as any[], erros: [] as string[] };
  let j: any;
  try { j = JSON.parse(texto); } catch { j = null; }
  if (!j || r.status >= 400) {
    registrar(`NFS-e ADN HTTP ${r.status}: ${texto}`);
    const erros = j ? JSON.stringify(j.Erros || j.erros || j).slice(0, 300) : `HTTP ${r.status}`;
    throw new Error(`O Ambiente Nacional da NFS-e respondeu com erro: ${erros}`);
  }
  const pega = (o: any, k: string) => o?.[k] ?? o?.[k.charAt(0).toLowerCase() + k.slice(1)];
  const lote = pega(j, 'LoteDFe') || [];
  const docs = lote.map((d: any) => ({
    nsu: Number(pega(d, 'NSU')) || 0, chave: String(pega(d, 'ChaveAcesso') || ''), tipo: String(pega(d, 'TipoDocumento') || ''),
    tipoEvento: pega(d, 'TipoEvento'), xml: pega(d, 'ArquivoXml') ? descompactar(String(pega(d, 'ArquivoXml'))) : '',
  }));
  const erros = (pega(j, 'Erros') || []).map((e: any) => `${pega(e, 'Codigo') || ''} ${pega(e, 'Descricao') || ''}`.trim());
  return { status: String(pega(j, 'StatusProcessamento') || ''), docs, erros };
}

export async function danfse(cert: Certificado, chave: string) {
  const r = await requisitar(`${URL_ADN}/danfse/${chave}`, cert, { headers: { Accept: 'application/pdf' } });
  if (r.status !== 200 || !r.corpo.subarray(0, 5).toString('latin1').startsWith('%PDF')) {
    registrar(`DANFSe ${chave} HTTP ${r.status}: ${r.corpo.toString('utf-8').slice(0, 2000)}`);
    throw new Error('O PDF desta NFS-e não está disponível no Ambiente Nacional agora.');
  }
  return r.corpo;
}
