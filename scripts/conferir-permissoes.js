// Confere a tabela de permissões (src/auth/permissoes.ts) contra as rotas dos controllers.
// Rota fora da tabela fica só para administrador; isto avisa para não esquecer de liberar quem usa.
// uso: npm run build && node scripts/conferir-permissoes.js
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const { ROTAS, CHAVES } = require(path.join(RAIZ, 'dist', 'auth', 'permissoes.js'));

const arquivos = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
  d.isDirectory() ? arquivos(path.join(dir, d.name)) : d.name.endsWith('.ts') ? [path.join(dir, d.name)] : []);

const rotas = [];
for (const f of arquivos(path.join(RAIZ, 'src'))) {
  let prefixo = null;
  let publico = false;
  for (const l of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const c = l.match(/@Controller\(\s*'([^']*)'\s*\)/);
    if (c) prefixo = c[1];
    if (/@Publico\(\)/.test(l)) publico = true;
    const m = l.match(/@(Get|Post|Put|Patch|Delete)\(\s*(?:'([^']*)')?\s*\)/);
    if (m && prefixo !== null) {
      const caminho = ('/' + [prefixo, m[2] || ''].filter(Boolean).join('/')).replace(/\/+/g, '/');
      rotas.push({ chave: `${m[1].toUpperCase()} ${caminho}`, publico, onde: path.relative(RAIZ, f) });
      publico = false;
    }
  }
}

const existentes = new Set(rotas.map((r) => r.chave));
const faltando = rotas.filter((r) => !r.publico && !(r.chave in ROTAS));
const sobrando = Object.keys(ROTAS).filter((k) => !existentes.has(k));
const chaveInvalida = Object.entries(ROTAS).flatMap(([k, v]) => (Array.isArray(v) ? v.filter((c) => !CHAVES.includes(c)).map((c) => `${k}: ${c}`) : []));

console.log(`${rotas.length} rotas, ${rotas.filter((r) => r.publico).length} públicas, ${Object.keys(ROTAS).length} na tabela.`);
for (const r of faltando) console.log(`FALTA NA TABELA (fica só para admin): ${r.chave}  (${r.onde})`);
for (const k of sobrando) console.log(`NA TABELA MAS SEM ROTA: ${k}`);
for (const k of chaveInvalida) console.log(`ABA QUE NÃO EXISTE: ${k}`);
if (faltando.length || sobrando.length || chaveInvalida.length) process.exit(1);
console.log('Tabela de permissões em dia.');
