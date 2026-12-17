// Simulador da integração com as impressoras: manda dados inventados para a API,
// no mesmo formato que o conector real (nuvem Bambu, serviço intermediário ou rede local) vai mandar.
// Serve para testar o painel de impressoras enquanto a integração real não existe.
//
// Uso:  INTEGRACAO_TOKEN=<o mesmo da API> node scripts/simular-impressoras.js [url-da-api] [--novo]
// (padrão: http://127.0.0.1:3001)
//
// Guarda o "estado das máquinas" num arquivo temporário (SIMULADOR_ESTADO ou <pasta temp>/forma-simulador-impressoras.json).
// Rodar de novo avança o relógio: as impressões em andamento terminam agora e outras começam.
// Como o conector real, manda sempre o histórico do dia inteiro (a API ignora o que já recebeu).
// --novo apaga o estado e começa um dia do zero.

const fs = require('fs');
const os = require('os');
const path = require('path');

const args = process.argv.slice(2);
const API = (args.find((a) => !a.startsWith('--')) || 'http://127.0.0.1:3001').replace(/\/+$/, '');
const TOKEN = process.env.INTEGRACAO_TOKEN;
if (!TOKEN) { console.error('Defina INTEGRACAO_TOKEN (o mesmo configurado na API).'); process.exit(1); }
const ARQ_ESTADO = process.env.SIMULADOR_ESTADO || path.join(os.tmpdir(), 'forma-simulador-impressoras.json');

const ARQUIVOS = [
  ['Vaso Onda M x4', 4, 'PLA', 'C2563A', 212],
  ['Vaso Canelado M x3', 3, 'PLA', '8FA98F', 186],
  ['Vaso Bolhas M x4', 4, 'PLA', 'E8B4B8', 240],
  ['Cachepo Ripado M x2', 2, 'PLA', 'C2563A', 198],
  ['Vaso Espiral G x1', 1, 'PLA', '2B2B2B', 164],
  ['Porta-velas Duna x6', 6, 'PLA', 'D9C7A7', 132],
  ['Luminaria Lua x1', 1, 'PETG', 'F4F4F4', 96],
];
const rnd = (n) => Math.floor(Math.random() * n);
const pad = (n) => String(n).padStart(2, '0');
const iso = (t) => new Date(t).toISOString();

function novaImpressao(serial, nome, inicio) {
  const [titulo, , material, cor, gramas] = ARQUIVOS[rnd(ARQUIVOS.length)];
  return {
    id_externo: `${serial}-${Math.floor(inicio / 60000)}`, serial, nome_impressora: nome, titulo, inicio: iso(inicio),
    status: 'imprimindo', peso_g: gramas, filamentos: [{ material, cor_hex: cor, gramas }],
    dur_prevista: (90 + rnd(120)) * 60e3,
  };
}

/** Termina uma impressão em andamento no instante `fim` (~8% falham). */
function terminar(imp, fim) {
  const falhou = Math.random() < 0.08;
  const gramas = imp.filamentos[0].gramas;
  const g = falhou ? Math.round(gramas * 0.4) : gramas;
  return {
    ...imp, status: falhou ? 'falhou' : 'concluida', fim: iso(fim), duracao_seg: Math.max(0, Math.round((fim - Date.parse(imp.inicio)) / 1000)),
    peso_g: g, filamentos: [{ ...imp.filamentos[0], gramas: g }],
  };
}

/** Estado da máquina depois de terminar (ou ao começar o dia): imprime de novo, fica ociosa, offline ou com falha. */
function sortearEstado(m, agora) {
  const sorte = Math.random();
  if (sorte < 0.7) {
    const inicio = agora - rnd(150) * 60e3;
    m.atual = novaImpressao(m.serial, m.nome, Math.min(agora, Math.max(inicio, m.livre_desde || 0)));
    m.estado = 'imprimindo';
  } else {
    m.atual = null;
    m.estado = sorte < 0.85 ? 'ociosa' : sorte < 0.93 ? 'offline' : 'falha';
  }
}

function diaNovo(agora) {
  const maquinas = [];
  const historico = [];
  for (let i = 1; i <= 18; i++) {
    const m = { serial: `0309DA4B${pad(i)}00${pad(i)}`, nome: `Impressora ${pad(i)}` };
    // histórico do dia: 2 a 5 impressões terminadas
    let t = agora - (10 + rnd(4)) * 3600e3;
    const n = 2 + rnd(4);
    for (let k = 0; k < n; k++) {
      const imp = novaImpressao(m.serial, m.nome, t);
      const falhando = Math.random() < 0.08;
      const fim = t + (falhando ? imp.dur_prevista * 0.4 : imp.dur_prevista);
      if (fim > agora) break;
      historico.push(terminar(imp, fim));
      t = fim + (5 + rnd(25)) * 60e3;
    }
    m.livre_desde = t;
    sortearEstado(m, agora);
    maquinas.push(m);
  }
  return { criado: agora, maquinas, historico };
}

(async () => {
  const agora = Date.now();
  let est = null;
  if (!args.includes('--novo') && fs.existsSync(ARQ_ESTADO)) {
    try { est = JSON.parse(fs.readFileSync(ARQ_ESTADO, "utf8")); } catch { est = null; }
    if (est && !(agora - (est.criado || 0) < 18 * 3600e3)) est = null; // estado de outro dia: começa de novo
  }
  if (!est) {
    est = diaNovo(agora);
    console.log('Dia novo simulado (estado em', ARQ_ESTADO + ')');
  } else {
    // o relógio andou: o que estava imprimindo termina agora; a máquina sorteia o próximo estado
    for (const m of est.maquinas) {
      if (m.atual) est.historico.push(terminar(m.atual, agora));
      else if (m.estado === 'offline' && Math.random() < 0.5) m.estado = 'ociosa';
      m.livre_desde = agora;
      sortearEstado(m, agora);
      if (m.atual) m.atual.inicio = iso(agora - rnd(10) * 60e3);
      if (m.atual) m.atual.id_externo = `${m.serial}-${Math.floor(Date.parse(m.atual.inicio) / 60000)}-${est.historico.length}`;
    }
  }
  fs.writeFileSync(ARQ_ESTADO, JSON.stringify(est));

  const impressoras = est.maquinas.map((m) => {
    const base = { serial: m.serial, nome: m.nome, estado: m.estado };
    if (m.estado === 'imprimindo') {
      const prog = Math.min(99, Math.max(1, Math.round(((agora - Date.parse(m.atual.inicio)) / m.atual.dur_prevista) * 100)));
      return { ...base, trabalho_atual: m.atual.titulo, progresso: prog, restante_min: Math.max(1, Math.round((m.atual.dur_prevista * (1 - prog / 100)) / 60e3)) };
    }
    if (m.estado === 'falha') return { ...base, trabalho_atual: 'Filamento acabou', progresso: 40 + rnd(40) };
    return base;
  });
  const limpa = ({ dur_prevista, ...x }) => x; // eslint-disable-line no-unused-vars
  const impressoes = [...est.historico, ...est.maquinas.filter((m) => m.atual).map((m) => m.atual)].map(limpa);

  const r = await fetch(`${API}/api/producao/integracao/receber`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-integracao-token': TOKEN },
    body: JSON.stringify({ origem: 'simulador', impressoras, impressoes }),
  });
  console.log(`HTTP ${r.status}`, await r.text());
})().catch((e) => { console.error(e.message); process.exit(1); });
