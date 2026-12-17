// Cria (ou atualiza) um administrador do sistema. A senha é guardada só como hash (scrypt).
//
// Uso (na pasta da API, com o DATABASE_URL do banco certo no ambiente ou no .env):
//   node scripts/criar-admin.js
// Pergunta nome, e-mail e senha (a senha não aparece enquanto digita).
// Sem terminal interativo, dá para passar por variáveis: ADMIN_NOME, ADMIN_EMAIL, ADMIN_SENHA.
//
// Se o e-mail já existir, o usuário vira administrador e a senha é trocada.

require('fs').existsSync('.env') && require('fs').readFileSync('.env', 'utf8').split(/\r?\n/).forEach((l) => {
  const m = l.match(/^\s*([A-Z_]+)\s*=\s*"?(.*?)"?\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
});
const readline = require('readline');
const { randomBytes, randomUUID, scryptSync } = require('crypto');
const { PrismaClient } = require('@prisma/client');

function pergunta(texto, oculto = false) {
  return new Promise((ok) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (oculto) rl._writeToOutput = (s) => rl.output.write(s.includes(texto) ? texto : '');
    rl.question(texto, (r) => { rl.close(); if (oculto) process.stdout.write('\n'); ok(r); });
  });
}

(async () => {
  const nome = (process.env.ADMIN_NOME || (await pergunta('Nome: '))).trim();
  const email = (process.env.ADMIN_EMAIL || (await pergunta('E-mail: '))).trim().toLowerCase();
  const senha = process.env.ADMIN_SENHA || (await pergunta('Senha (mín. 8, letras e números): ', true));
  if (!nome || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Nome ou e-mail inválido.');
  if (senha.length < 8 || !/[a-zA-Z]/.test(senha) || !/\d/.test(senha)) throw new Error('A senha precisa ter 8+ caracteres, com letras e números.');

  const sal = randomBytes(16);
  const senha_hash = `scrypt$${sal.toString('hex')}$${scryptSync(senha, sal, 64).toString('hex')}`;
  const db = new PrismaClient();
  try {
    const existe = await db.usuario.findUnique({ where: { email } });
    if (existe) {
      await db.usuario.update({ where: { email }, data: { nome, senha_hash, papel: 'admin' } });
      await db.sessao.deleteMany({ where: { usuario_id: existe.id } });
      console.log(`Administrador atualizado: ${nome} <${email}>`);
    } else {
      await db.usuario.create({ data: { id: randomUUID(), nome, email, senha_hash, papel: 'admin', criado_em: new Date().toISOString().replace('Z', '+00:00') } });
      console.log(`Administrador criado: ${nome} <${email}>`);
    }
  } finally {
    await db.$disconnect();
  }
})().catch((e) => { console.error('Erro:', e.message); process.exit(1); });
