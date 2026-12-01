// Vigia do Lattes: confere, sem login, o que o CNPq expõe ao público e de
// que o editor depende. O CNPq não publica roadmap nem changelog, então a
// única maneira de saber que algo mudou é olhar de tempos em tempos. O que
// fica atrás da sessão do usuário (menu, formulários, campos) é conferido
// pela extensão, em src/bridge/contract.ts; aqui só o que é público.
//
//   node scripts/vigia-lattes.ts [--saida relatorio.md] [--guardar pasta]
//
// Sai com 1 quando alguma conferência mostra mudança. Conferência sem
// resposta (Portal Memória fora do ar ou recusando o runner) sai com 0 e vira
// aviso. O relatório é Markdown, para o resumo do job e para a issue que o
// workflow abre.

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

/** Página do Extrator Lattes, onde o CNPq publica o XSD e diz quando o atualizou. */
const EXTRACAO_URL = 'https://memoria.cnpq.br/web/portal-lattes/extracoes-de-dados';
/** O XSD em si, linkado dessa página (observado em 12/10/2026). */
const XSD_URL = 'https://memoria.cnpq.br/documents/313759/1ee5aab5-84eb-4551-8dc2-c99764423c33';
/** O que a página diz hoje sobre o XSD; se o texto mudar, o CNPq mexeu no schema. */
const XSD_DATE_MARKER = 'atualizado em 12/09/2022';
const XSD_LOCAL = join(root, 'schema', 'CurriculoLattes_12_09_2022.xsd');
/** A foto do perfil, que o editor carrega com o código do currículo (src/ui/profile.ts). */
const FOTO_URL = 'https://servicosweb.cnpq.br/wspessoa/servletrecuperafoto?tipo=1&id=K4000000A0';
/** Entrada do Lattes e menu do editor (sem sessão, o menu manda para a entrada). */
const LATTES_URL = 'https://lattes.cnpq.br/';
const MENU_URL = 'https://wwws.cnpq.br/cvlattesweb/PKG_MENU.menu';

interface Check {
  detail: string;
  /**
   * O CNPq não respondeu (erro de rede, 403, 429 ou 5xx no Portal Memória), então
   * não dá para dizer se algo mudou. Não abre issue; aparece no resumo e como
   * aviso na execução.
   */
  inconclusive?: boolean;
  name: string;
  ok: boolean;
}

const UA = 'lattes-editor vigia (https://github.com/rlueder/lattes-editor)';
/** Limite por tentativa; timeout não se repete e é inconclusivo só no Portal Memória. */
const TIMEOUT_MS = 60_000;
/** Tentativas para um erro de rede (DNS, TLS, conexão derrubada) e a espera entre elas. */
const ATTEMPTS = 3;
const RETRY_WAIT_MS = 5_000;

/** Distingue falhas de transporte dos erros locais nas conferências. */
class FetchError extends Error {}

async function fetchBytes(url: string): Promise<{ bytes: Uint8Array; res: Response }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': UA },
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return { bytes: new Uint8Array(await res.arrayBuffer()), res };
    } catch (err) {
      if (attempt >= ATTEMPTS || (err instanceof Error && err.name === 'TimeoutError'))
        throw new FetchError(describeError(err), { cause: err });
      await sleep(RETRY_WAIT_MS);
    }
  }
}

/**
 * O fetch do Node só diz "fetch failed"; o motivo (ECONNRESET, ETIMEDOUT,
 * erro de certificado) fica em `cause`, e é ele que separa um bloqueio do
 * runner de uma falha do servidor.
 */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const { cause } = err;
  const code = cause instanceof Error && 'code' in cause ? `${String(cause.code)}: ` : '';
  const why = cause instanceof Error ? ` (causa: ${code}${cause.message})` : '';
  return `${err.name}: ${err.message}${why}`;
}

/**
 * Uma conferência que estoura (DNS, TLS, timeout, arquivo local faltando)
 * vira linha no relatório, em vez de derrubar o script sem relatório
 * nenhum. Nas conferências do Portal Memória, apenas erros de transporte
 * contam como "sem resposta". Erros locais continuam causando falha.
 */
async function guarded(
  name: string,
  check: () => Promise<Check>,
  inconclusiveOnError = false,
): Promise<Check> {
  try {
    return await check();
  } catch (err) {
    return {
      detail: `não deu para conferir (${describeError(err instanceof FetchError ? err.cause : err)})`,
      inconclusive: inconclusiveOnError && err instanceof FetchError,
      name,
      ok: false,
    };
  }
}

/** Bloqueios e erros de servidor são inconclusivos; remoções exigem atenção. */
const httpFailure = (name: string, detail: string, status: number): Check => ({
  detail,
  inconclusive: status === 403 || status === 429 || status >= 500,
  name,
  ok: false,
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function checkXsd(saveTo?: string): Promise<Check> {
  const local = new Uint8Array(readFileSync(XSD_LOCAL));
  const { bytes, res } = await fetchBytes(XSD_URL);
  if (!res.ok) return httpFailure('XSD publicado', `HTTP ${res.status} em ${XSD_URL}`, res.status);
  const same = sha256(bytes) === sha256(local);
  if (!same && saveTo) {
    mkdirSync(saveTo, { recursive: true });
    writeFileSync(join(saveTo, 'CurriculoLattes_remoto.xsd'), bytes);
  }
  return {
    detail: same
      ? `igual ao do repositório (${bytes.length} bytes, sha256 ${sha256(bytes).slice(0, 12)}…)`
      : `DIFERENTE do repositório: ${bytes.length} bytes (local ${local.length}), sha256 ${sha256(bytes).slice(0, 12)}… (local ${sha256(local).slice(0, 12)}…). Rode pnpm gen:schema com o arquivo novo.`,
    name: 'XSD publicado',
    ok: same,
  };
}

async function checkXsdPage(): Promise<Check> {
  const { bytes, res } = await fetchBytes(EXTRACAO_URL);
  const html = new TextDecoder('utf-8').decode(bytes);
  if (!res.ok) return httpFailure('Página do Extrator', `HTTP ${res.status}`, res.status);
  const hasMarker = html.includes(XSD_DATE_MARKER);
  const hasLink = html.includes(XSD_URL.replace('https://memoria.cnpq.br', ''));
  const said = /atualizado em [^)<]*/.exec(html)?.[0];
  return {
    detail:
      hasMarker && hasLink
        ? `ainda diz "${XSD_DATE_MARKER}" e linka o mesmo arquivo`
        : `${hasMarker ? 'data igual' : `a data mudou: "${said ?? 'texto não encontrado'}"`}; ${hasLink ? 'link igual' : 'o link do XSD mudou'}`,
    name: 'Página do Extrator',
    ok: hasMarker && hasLink,
  };
}

async function checkFoto(): Promise<Check> {
  const { bytes, res } = await fetchBytes(FOTO_URL);
  const type = res.headers.get('content-type') ?? '';
  const ok = res.ok && type.startsWith('image/');
  return {
    detail: `HTTP ${res.status}, ${type || 'sem content-type'}, ${bytes.length} bytes`,
    name: 'Foto do perfil',
    ok,
  };
}

async function checkPage(name: string, url: string, marker: string): Promise<Check> {
  const { bytes, res } = await fetchBytes(url);
  const html = new TextDecoder('latin1').decode(bytes);
  const ok = res.ok && html.includes(marker);
  return {
    detail: `HTTP ${res.status}${ok ? '' : `, sem "${marker}" na resposta`}`,
    name,
    ok,
  };
}

const changed = (checks: Check[]) => checks.filter((c) => !c.ok && !c.inconclusive);
const unreached = (checks: Check[]) => checks.filter((c) => c.inconclusive);

function headline(checks: Check[]): string {
  const total = checks.length;
  const parts = [
    changed(checks).length ? `${changed(checks).length} de ${total} conferências falharam` : '',
    unreached(checks).length ? `${unreached(checks).length} sem resposta do CNPq` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'tudo como o esperado';
}

function report(checks: Check[]): string {
  const status = (c: Check) => (c.ok ? 'ok' : c.inconclusive ? 'sem resposta' : '**mudou**');
  const cell = (value: string) => value.replaceAll('|', '&#124;').replace(/\r\n|\r|\n/g, '<br>');
  const lines = [
    `## Vigia do Lattes: ${headline(checks)}`,
    '',
    `Conferido em ${new Date().toISOString()}.`,
    '',
    '| Conferência | Resultado | Detalhe |',
    '| --- | --- | --- |',
    ...checks.map((c) => `| ${cell(c.name)} | ${status(c)} | ${cell(c.detail)} |`),
    '',
    ...(unreached(checks).length
      ? [
          'Conferência sem resposta não abre issue. Se continuar assim por várias segundas, o vigia está cego para o XSD e vale conferir à mão.',
          '',
        ]
      : []),
    'O que fica atrás do login (menu, formulários, campos) só a extensão confere, sozinha, com o Lattes aberto; o painel do conector mostra quando há problema.',
  ];
  return lines.join('\n');
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const saveTo = arg('--guardar');
const results = await Promise.all([
  guarded('XSD publicado', () => checkXsd(saveTo), true),
  guarded('Página do Extrator', checkXsdPage, true),
  guarded('Foto do perfil', checkFoto),
  guarded('Entrada do Lattes', () => checkPage('Entrada do Lattes', LATTES_URL, 'Lattes')),
  guarded('Menu do editor (sem sessão)', () =>
    checkPage('Menu do editor (sem sessão)', MENU_URL, 'lattes.cnpq.br'),
  ),
]);
const md = report(results);
const out = arg('--saida');
if (out) writeFileSync(out, `${md}\n`);
console.log(md);
const escapeCommand = (value: string) =>
  value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
const escapeProperty = (value: string) =>
  escapeCommand(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
for (const c of unreached(results))
  console.log(`::warning title=${escapeProperty(c.name)}::${escapeCommand(c.detail)}`);
process.exitCode = changed(results).length ? 1 : 0;
