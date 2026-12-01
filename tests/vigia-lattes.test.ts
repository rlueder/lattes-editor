import { readFileSync, writeFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    mkdirSync: vi.fn(),
    readFileSync: vi.fn(actual.readFileSync),
    writeFileSync: vi.fn(),
  };
});
vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }));

const xsdUrl = 'https://memoria.cnpq.br/documents/313759/1ee5aab5-84eb-4551-8dc2-c99764423c33';
const pageUrl = 'https://memoria.cnpq.br/web/portal-lattes/extracoes-de-dados';
const xsd = new TextEncoder().encode('<schema/>');
const page = `atualizado em 12/09/2022 ${xsdUrl}`;
const fetchMock = vi.fn<typeof fetch>();
let logs: string[];
const originalExitCode = process.exitCode;

function normalResponse(url: string): Response {
  if (url === xsdUrl) return new Response(xsd);
  if (url === pageUrl) return new Response(page);
  if (url.includes('servletrecuperafoto'))
    return new Response('foto sintética', { headers: { 'content-type': 'image/gif' } });
  return new Response('Lattes https://lattes.cnpq.br');
}

async function run(): Promise<string> {
  await import('../scripts/vigia-lattes.ts');
  return logs.join('\n');
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((message: unknown) => logs.push(String(message)));
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'vigia-lattes.ts']);
  vi.mocked(readFileSync).mockReturnValue(Buffer.from(xsd));
  fetchMock.mockImplementation(async (url) => normalResponse(String(url)));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('vigia do Lattes', () => {
  it('passa quando o conteúdo permanece igual', async () => {
    expect(await run()).toContain('tudo como o esperado');
    expect(process.exitCode).toBe(0);
  });

  it.each([403, 429, 500, 503])('trata HTTP %i no Portal Memória como aviso', async (status) => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('memoria.cnpq.br')
        ? new Response('', { status })
        : normalResponse(String(url)),
    );
    expect(await run()).toContain('::warning');
    expect(process.exitCode).toBe(0);
  });

  it.each([xsdUrl, pageUrl])('mantém falha para remoção em %s', async (target) => {
    for (const status of [404, 410]) {
      vi.resetModules();
      process.exitCode = undefined;
      fetchMock.mockImplementation(async (url) =>
        String(url) === target ? new Response('', { status }) : normalResponse(String(url)),
      );
      await run();
      expect(process.exitCode).toBe(1);
    }
  });

  it('repete erros de rede e informa a causa como aviso', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('memoria.cnpq.br'))
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('conexão encerrada'), { code: 'ECONNRESET' }),
        });
      return normalResponse(String(url));
    });
    const output = await run();
    expect(output).toContain('ECONNRESET');
    expect(output).toContain('::warning');
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('memoria.cnpq.br')),
    ).toHaveLength(6);
    expect(process.exitCode).toBe(0);
  });

  it('não oculta falha de leitura do XSD local', async () => {
    vi.mocked(readFileSync).mockImplementation(() => {
      throw new Error('ENOENT: arquivo local ausente');
    });
    expect(await run()).toContain('ENOENT');
    expect(process.exitCode).toBe(1);
  });

  it.each([
    [xsdUrl, 0],
    [pageUrl, 0],
    ['https://lattes.cnpq.br/', 1],
  ])('não repete timeout em %s e mantém saída %i', async (target, exitCode) => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url) === target) throw new DOMException('Tempo esgotado', 'TimeoutError');
      return normalResponse(String(url));
    });
    expect(await run()).toContain('TimeoutError');
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === target)).toHaveLength(1);
    expect(process.exitCode).toBe(exitCode);
  });

  it('não oculta falha ao guardar o XSD alterado', async () => {
    vi.spyOn(process, 'argv', 'get').mockReturnValue([
      'node',
      'vigia-lattes.ts',
      '--guardar',
      'vigia-out',
    ]);
    fetchMock.mockImplementation(async (url) =>
      String(url) === xsdUrl ? new Response('alterado') : normalResponse(String(url)),
    );
    vi.mocked(writeFileSync).mockImplementation(() => {
      throw new Error('EACCES: escrita recusada');
    });
    expect(await run()).toContain('EACCES');
    expect(process.exitCode).toBe(1);
  });

  it.each([xsdUrl, pageUrl, 'https://lattes.cnpq.br/'])(
    'mantém falha para conteúdo inesperado em %s',
    async (target) => {
      fetchMock.mockImplementation(async (url) =>
        String(url) === target ? new Response('alterado') : normalResponse(String(url)),
      );
      await run();
      expect(process.exitCode).toBe(1);
    },
  );

  it('escapa caracteres especiais nas anotações do Actions', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url) === xsdUrl) throw new TypeError('100%\r\n::error::mensagem externa');
      return normalResponse(String(url));
    });
    await run();
    const warning = logs.find((line) => line.startsWith('::warning'));
    expect(warning).toContain('100%25%0D%0A::error::mensagem externa');
    expect(warning).not.toMatch(/[\r\n]/);
    expect(logs.join('\n')).not.toContain('\n::error::');
    expect(process.exitCode).toBe(0);
  });
});
