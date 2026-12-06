// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { ClientOptions } from '@tauri-apps/plugin-http';
import { allowsSelfSignedCert, tlsFetch, tlsFetchOptions } from '@/utils/tls';

describe('allowsSelfSignedCert', () => {
  it('keeps accepting self-signed certs for a server saved before the option existed', () => {
    expect(allowsSelfSignedCert({})).toBe(true);
  });

  it('follows an explicit choice', () => {
    expect(allowsSelfSignedCert({ allowSelfSignedCert: false })).toBe(false);
    expect(allowsSelfSignedCert({ allowSelfSignedCert: true })).toBe(true);
  });
});

describe('tlsFetchOptions', () => {
  it('relaxes certificate checks only when allowed', () => {
    expect(tlsFetchOptions(true)).toEqual({
      danger: { acceptInvalidCerts: true, acceptInvalidHostnames: true },
    });
    expect(tlsFetchOptions(false)).toEqual({});
  });
});

describe('tlsFetch', () => {
  const relaxed = { danger: { acceptInvalidCerts: true, acceptInvalidHostnames: true } };
  const redirect = (status: number, location: string) =>
    new Response(null, { status, headers: { Location: location } });
  const respond = (...responses: Response[]) => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit & ClientOptions) => {
      const res = responses.shift();
      if (!res) throw new Error('unexpected request');
      return res;
    });
    return fetch;
  };

  it('leaves a verified request to the client, redirects included', async () => {
    const fetch = respond(new Response('ok'));
    await tlsFetch(fetch, 'https://books.lan/feed', { method: 'GET' }, false);
    expect(fetch).toHaveBeenCalledWith('https://books.lan/feed', { method: 'GET' });
  });

  it('passes a web proxy path through, where the browser follows redirects itself', async () => {
    const fetch = respond(new Response('feed'));
    const res = await tlsFetch(fetch, '/api/opds/proxy?url=x', {}, true);
    expect(await res.text()).toBe('feed');
  });

  it('keeps accepting self-signed certificates on redirects within the origin', async () => {
    const fetch = respond(redirect(302, '/opds/root'), new Response('feed'));
    const res = await tlsFetch(fetch, 'https://books.lan/opds', {}, true);
    expect(await res.text()).toBe('feed');
    expect(fetch.mock.calls.map(([url, init]) => [url, init.danger, init.maxRedirections])).toEqual(
      [
        ['https://books.lan/opds', relaxed.danger, 0],
        ['https://books.lan/opds/root', relaxed.danger, 0],
      ],
    );
  });

  it('verifies a redirect to another origin, strips credentials, and stays manual', async () => {
    const fetch = respond(redirect(302, 'https://cdn.example.com/book.epub'), new Response('epub'));
    const headers = { Authorization: 'Basic dTpw', Cookie: 's=1', Accept: '*/*' };
    const res = await tlsFetch(fetch, 'https://books.lan/get/1', { headers }, true);
    expect(await res.text()).toBe('epub');
    const [url, init] = fetch.mock.calls[1]!;
    expect(url).toBe('https://cdn.example.com/book.epub');
    expect(init.danger).toBeUndefined();
    expect(init.maxRedirections).toBe(0);
    expect(init.headers).toEqual({ accept: '*/*' });
  });

  it('strips X-Auth-Key, X-Upstream-Authorization, X-Api-Key, and custom headers on cross-origin redirect while keeping safe allowlisted headers', async () => {
    const fetch = respond(redirect(302, 'https://cdn.example.com/book.epub'), new Response('epub'));
    const headers = {
      Authorization: 'Bearer secret',
      Cookie: 'session=abc',
      'Proxy-Authorization': 'Basic proxy',
      'X-Auth-Key': 'kosync-key',
      'X-Auth-User': 'alice',
      'X-Upstream-Authorization': 'Basic dXNlcjpwYXNz',
      'X-Api-Key': 'api-key-123',
      'CF-Access-Client-Id': 'cf-id',
      'CF-Access-Client-Secret': 'cf-secret',
      'X-Custom-Token': 'custom-secret',
      Origin: 'https://internal.local',
      Accept: 'application/epub+zip',
      'Accept-Language': 'en-US',
      Range: 'bytes=0-1023',
      'User-Agent': 'BookRoom/1.0',
      'If-Modified-Since': 'Wed, 21 Oct 2015 07:28:00 GMT',
      'If-None-Match': '"etag-1"',
      'Content-Type': 'application/json',
    };

    const res = await tlsFetch(fetch, 'https://books.lan/get/1', { headers }, true);
    expect(await res.text()).toBe('epub');

    const [url, init] = fetch.mock.calls[1]!;
    expect(url).toBe('https://cdn.example.com/book.epub');
    expect(init.danger).toBeUndefined();
    expect(init.maxRedirections).toBe(0);
    expect(init.headers).toEqual({
      accept: 'application/epub+zip',
      'accept-language': 'en-US',
      range: 'bytes=0-1023',
      'user-agent': 'BookRoom/1.0',
      'if-modified-since': 'Wed, 21 Oct 2015 07:28:00 GMT',
      'if-none-match': '"etag-1"',
      'content-type': 'application/json',
    });
  });

  it('manually follows redirects and strips custom/auth headers even when allowSelfSigned is false', async () => {
    const fetch = respond(
      redirect(302, '/step1'),
      redirect(302, 'https://cdn.example.com/book.epub'),
      new Response('epub'),
    );
    const headers = {
      'X-Auth-Key': 'secret-key',
      'X-Upstream-Authorization': 'Basic dTpw',
      'X-Api-Key': 'secret-api',
      'CF-Access-Client-Secret': 'cf-secret',
      Origin: '',
      Accept: '*/*',
    };

    const res = await tlsFetch(fetch, 'https://books.lan/get/1', { headers }, false);
    expect(await res.text()).toBe('epub');

    expect(fetch.mock.calls).toHaveLength(3);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ maxRedirections: 0 });
    expect(fetch.mock.calls[0]![1]).not.toHaveProperty('danger');
    expect(fetch.mock.calls[1]![0]).toBe('https://books.lan/step1');
    expect(fetch.mock.calls[1]![1].headers).toEqual(headers);
    expect(fetch.mock.calls[2]![0]).toBe('https://cdn.example.com/book.epub');
    expect(fetch.mock.calls[2]![1].danger).toBeUndefined();
    expect(fetch.mock.calls[2]![1].maxRedirections).toBe(0);
    expect(fetch.mock.calls[2]![1].headers).toEqual({ origin: '', accept: '*/*' });
  });

  it('keeps tracking origin manually across multi-hop redirects and never restores stripped credentials or danger', async () => {
    const fetch = respond(
      redirect(302, '/same-origin'),
      redirect(302, 'https://cdn1.example.com/hop1'),
      redirect(302, 'https://cdn2.example.com/hop2'),
      redirect(302, 'https://books.lan/bounce-back'),
      new Response('done'),
    );
    const headers = {
      'X-Auth-Key': 'secret',
      'X-Api-Key': 'api-key',
      'X-Upstream-Authorization': 'Bearer tok',
      Accept: '*/*',
    };

    const res = await tlsFetch(fetch, 'https://books.lan/start', { headers }, true);
    expect(await res.text()).toBe('done');

    expect(fetch.mock.calls).toHaveLength(5);
    // Hop 0 & Hop 1: same origin keeps relaxed TLS and credentials.
    expect(fetch.mock.calls[0]![1].danger).toEqual(relaxed.danger);
    expect(fetch.mock.calls[1]![1].danger).toEqual(relaxed.danger);
    expect(fetch.mock.calls[1]![1].headers).toEqual(headers);

    // Hop 2 & Hop 3: cross-origin hops stay manual, verified, and stripped.
    expect(fetch.mock.calls[2]![0]).toBe('https://cdn1.example.com/hop1');
    expect(fetch.mock.calls[2]![1].danger).toBeUndefined();
    expect(fetch.mock.calls[2]![1].maxRedirections).toBe(0);
    expect(fetch.mock.calls[2]![1].headers).toEqual({ accept: '*/*' });

    expect(fetch.mock.calls[3]![0]).toBe('https://cdn2.example.com/hop2');
    expect(fetch.mock.calls[3]![1].danger).toBeUndefined();
    expect(fetch.mock.calls[3]![1].maxRedirections).toBe(0);
    expect(fetch.mock.calls[3]![1].headers).toEqual({ accept: '*/*' });

    // Hop 4: bounce back to start origin still does not re-enable danger or credentials.
    expect(fetch.mock.calls[4]![0]).toBe('https://books.lan/bounce-back');
    expect(fetch.mock.calls[4]![1].danger).toBeUndefined();
    expect(fetch.mock.calls[4]![1].maxRedirections).toBe(0);
    expect(fetch.mock.calls[4]![1].headers).toEqual({ accept: '*/*' });
  });

  it('does not follow redirects to non-http(s) schemes', async () => {
    const redirectRes = redirect(302, 'file:///etc/passwd');
    const fetch = respond(redirectRes);
    const res = await tlsFetch(fetch, 'https://books.lan/get', {}, true);
    expect(res).toBe(redirectRes);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('turns a redirected POST into a GET unless the status keeps the method', async () => {
    const fetch = respond(
      redirect(303, '/done'),
      new Response('ok'),
      redirect(307, '/retry'),
      new Response('ok'),
    );
    await tlsFetch(fetch, 'https://books.lan/sync', { method: 'POST', body: '{}' }, true);
    await tlsFetch(fetch, 'https://books.lan/sync', { method: 'POST', body: '{}' }, true);
    expect(fetch.mock.calls.map(([, init]) => [init.method, init.body])).toEqual([
      ['POST', '{}'],
      ['GET', undefined],
      ['POST', '{}'],
      ['POST', '{}'],
    ]);
  });

  it('gives up on a redirect loop', async () => {
    const fetch = vi.fn(async () => redirect(302, '/loop'));
    await expect(tlsFetch(fetch, 'https://books.lan/loop', {}, true)).rejects.toThrow(
      'Too many redirects',
    );
  });
});
