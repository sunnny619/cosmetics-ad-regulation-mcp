import { env as baseEnv } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index';
import { CORPUS_VERSION } from '../src/regulation/corpus.generated';
import { resetSemanticCache } from '../src/regulation/semantic';
import { callTool, fakeAi, headers, mcpKey, message, protocolVersion, rpc, unit } from './helpers';

const env: Env = { ...(baseEnv as unknown as Env), MCP_API_KEY: mcpKey };

beforeEach(() => resetSemanticCache());

describe('MCP connection', () => {
  it('initializes statelessly and lists the four tools', async () => {
    const initialize = await worker.fetch(rpc('initialize', {
      protocolVersion, capabilities: {}, clientInfo: { name: 'synthetic-test-client', version: '1.0.0' },
    }), env);
    expect(initialize.status).toBe(200);
    expect(initialize.headers.get('Mcp-Session-Id')).toBeNull();
    expect(await message(initialize)).toMatchObject({ id: 1, result: {
      protocolVersion, serverInfo: { name: 'cosmetics-ad-regulation' }, capabilities: { tools: {} },
    } });

    const ready = await worker.fetch(new Request('https://example.test/mcp', {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }), env);
    expect(ready.status).toBe(202);

    const listed = await message(await worker.fetch(rpc('tools/list', {}, 2), env));
    const tools = listed.result.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    expect(tools.map((tool) => tool.name).sort()).toEqual(['echo', 'get_regulation', 'search_regulations', 'search_regulations_batch']);
    expect(tools.every((tool) => tool.annotations?.readOnlyHint)).toBe(true);
  });

  it('echoes text with private headers', async () => {
    const text = '  120시간 보습\n* 시험 조건 확인  ';
    const response = await worker.fetch(rpc('tools/call', { name: 'echo', arguments: { text } }, 3), env);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await message(response)).toMatchObject({ id: 3, result: { structuredContent: { text } } });
  });

  it.each([undefined, 'short', 'a'.repeat(513), 'invalid key with spaces over 32 characters'])('fails closed for invalid MCP configuration: %s', async (key) => {
    const response = await worker.fetch(rpc('tools/list'), { ...env, MCP_API_KEY: key });
    expect(response.status).toBe(503);
    expect((await message(response)).error.message).toContain('설정');
  });

  it.each(['', 'Bearer wrong-key', 'Basic credentials', `Bearer ${'a'.repeat(513)}`])('rejects unauthorized requests: %s', async (authorization) => {
    const request = rpc('tools/list');
    request.headers.set('Authorization', authorization);
    const response = await worker.fetch(request, env);
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('Bearer');
    expect(await response.text()).not.toContain(mcpKey);
  });

  it('lets the platform gateway authenticate when MCP_AUTH_MODE is platform', async () => {
    const gatewayEnv: Env = { ...env, MCP_API_KEY: undefined, MCP_AUTH_MODE: 'platform' };
    const request = rpc('tools/list');
    request.headers.delete('Authorization');
    request.headers.set('Origin', 'https://builder.example');
    const response = await worker.fetch(request, gatewayEnv);
    expect(response.status).toBe(200);
    expect((await message(response)).result.tools.length).toBe(4);
  });

  it.each([undefined, 'none', 'PLATFORM'])('keeps its own key check for any other MCP_AUTH_MODE: %s', async (mode) => {
    const request = rpc('tools/list');
    request.headers.delete('Authorization');
    const response = await worker.fetch(request, { ...env, MCP_AUTH_MODE: mode });
    expect(response.status).toBe(401);
  });

  it.each(['https://untrusted.example', 'null', 'https://example.test.attacker.example'])('rejects a foreign Origin: %s', async (origin) => {
    const request = rpc('tools/list');
    request.headers.set('Origin', origin);
    expect((await worker.fetch(request, env)).status).toBe(403);
  });

  it.each(['GET', 'DELETE', 'PUT'])('does not expose a %s session endpoint', async (method) => {
    const response = await worker.fetch(new Request('https://example.test/mcp', { method, headers }), env);
    expect(response.status).toBe(405);
  });

  it('returns protocol errors for unknown tools and malformed JSON, and limits the body', async () => {
    expect((await callTool('not_registered', {}, env)).error).toMatchObject({ code: -32602 });
    const malformed = await worker.fetch(new Request('https://example.test/mcp', { method: 'POST', headers, body: '{broken' }), env);
    expect(malformed.status).toBe(400);
    const large = await worker.fetch(rpc('tools/call', { name: 'echo', arguments: { text: 'a'.repeat(33 * 1024) } }), env);
    expect(large.status).toBe(413);
  });
});

describe('search_regulations tool', () => {
  const product = { name: '○○크림', type: 'skin_care', functional_types: ['non_functional'] };

  it('returns text and the shared structured output without Workers AI', async () => {
    const result = (await callTool('search_regulations', { claim_text: '인체적용시험 보고서', product, top_k: 3 }, env)).result;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ product, corpus_version: CORPUS_VERSION });
    expect(result.structuredContent.claims).toHaveLength(1);
    expect(result.structuredContent.claims[0]).toMatchObject({ claim_text: '인체적용시험 보고서', status: 'ok', mode: 'keyword_only' });
    expect(result.structuredContent.claims[0].results).toHaveLength(3);
    expect(result.content[0].text).toContain('키워드만');
  });

  it('uses semantic search when Workers AI is bound', async () => {
    const id = unit('지침_별표1_의약품오인_피부관련표현').chunkIds[0];
    const query = '흉터 자국을 없애 줘요';
    const result = (await callTool('search_regulations', { claim_text: query, product, include_details: true }, { ...env, AI: fakeAi({ [query]: { [id]: 0.8 } }) as unknown as Ai })).result;
    expect(result.structuredContent.claims[0].mode).toBe('hybrid');
    expect(result.structuredContent.claims[0].results[0]).toMatchObject({ chunk_id: id, vector_score: 0.8 });
    expect(result.content[0].text).toContain('의미+키워드');
  });

  it.each([
    ['empty claim', { claim_text: ' ', product }], ['unknown kind', { claim_text: '보습', product, kinds: ['blog'] }],
    ['too many results', { claim_text: '보습', product, top_k: 6 }], ['extra field', { claim_text: '보습', product, extra: 1 }],
    ['too long', { claim_text: '가'.repeat(301), product }], ['missing product', { claim_text: '보습' }],
    ['old query field', { query: '보습', product }],
  ])('rejects %s', async (_name, args) => {
    const response = await callTool('search_regulations', args, env);
    expect(response.error ?? response.result.isError).toBeTruthy();
  });
});

describe('get_regulation tool', () => {
  it('returns the clause or a clear error', async () => {
    const law14 = unit('화장품법_제14조_표시광고_실증');
    const found = (await callTool('get_regulation', { id: law14.unitId }, env)).result;
    expect(found.structuredContent.parts).toHaveLength(2);
    expect(found.content[0].text).toContain('제14조');
    expect((await callTool('get_regulation', { id: 'r999' }, env)).result.isError).toBe(true);
    const malformed = await callTool('get_regulation', { id: '../etc' }, env);
    expect(malformed.error ?? malformed.result.isError).toBeTruthy();
  });
});

describe('other routes', () => {
  it('reports health without secrets', async () => {
    const response = await worker.fetch(new Request('https://example.test/health'), env);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ corpus_version: CORPUS_VERSION, chunks: 56, units: 49, semantic_search: false, mcp_endpoint: '/mcp' });
    expect(JSON.stringify(body)).not.toContain(mcpKey);
  });

  it('returns 404 for unknown paths', async () => {
    expect((await worker.fetch(new Request('https://example.test/admin'), env)).status).toBe(404);
  });
});
