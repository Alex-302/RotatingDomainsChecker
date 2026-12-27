import { jest, describe, test, expect } from '@jest/globals';
import {
  extractMirrorTarget,
  compileMirrorRegex,
  unescapeMirrorText,
  extractHostCandidates,
  parseCandidateUrl,
} from '../src/mirrorExtractor.js';
import { HttpResolver } from '../src/httpResolver.js';
import { ContentProbe } from '../src/probe.js';
import type { Config, MirrorExtractRule } from '../src/types.js';

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    http: {
      timeout: 5000,
      resolveTimeout: 5000,
      heuristicTimeout: 3000,
      retries: 3,
      userAgent: 'TestAgent/1.0',
    },
    processing: {
      redirectDepth: 5,
    },
    contentProbe: {
      enabled: true,
    },
    antibot: {
      detectCodes: [403, 409],
      detectUrlPattern: '__cf_chl_tk',
    },
    heuristic: {
      forceHeuristicOnCodes: [404, 500],
      maxAttempts: 5,
    },
    skip_text: [],
    ...overrides,
  } as unknown as Config;
}

function makeFakeResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
  return {
    status,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    text: async () => body,
    arrayBuffer: async () => new ArrayBuffer(0),
  } as unknown as Response;
}

function makeHtmlResponse(body: string): Response {
  return makeFakeResponse(200, body, { 'content-type': 'text/html; charset=utf-8' });
}

describe('mirror_extract regex helpers', () => {
  test('compileMirrorRegex supports /regex/flags literal and plain string', () => {
    const literal = compileMirrorRegex('/mirror\\s*=\\s*([^"\']+)/i');
    expect(literal).toBeInstanceOf(RegExp);
    expect(literal!.flags).toContain('i');
    expect(literal!.test('MIRROR = "https://example200.com/"')).toBe(true);

    const plain = compileMirrorRegex('mirror\\s*=\\s*"([^"]+)"');
    expect(plain).toBeInstanceOf(RegExp);
    expect(plain!.flags).toBe('');
    expect(plain!.test('mirror = "https://example200.com/"')).toBe(true);

    expect(compileMirrorRegex('[invalid')).toBeUndefined();
    expect(compileMirrorRegex('')).toBeUndefined();

    // Invalid literal flags/pattern fall back to treating input as a plain regex
    const fallback = compileMirrorRegex('/e/abc');
    expect(fallback).toBeInstanceOf(RegExp);
    expect(fallback!.test('/e/abc')).toBe(true);
  });

  test('unescapeMirrorText decodes slash, unicode and hex escapes without executing code', () => {
    expect(unescapeMirrorText('https:\\/\\/example200.com\\/e\\/abc')).toBe('https://example200.com/e/abc');
    expect(unescapeMirrorText('https:\\u002F\\u002Fexample200.com')).toBe('https://example200.com');
    expect(unescapeMirrorText('https:\\x2F\\x2Fexample200.com')).toBe('https://example200.com');
  });

  test('extractHostCandidates finds hosts with and without protocol and normalizes them', () => {
    const candidates = extractHostCandidates(
      'https://example200.com/e/a and example201.com/e/b and www.example375.com'
    );
    expect(candidates.map((c) => c.hostname)).toEqual([
      'example200.com',
      'example201.com',
      'www.example375.com',
    ]);
    expect(candidates[0].url).toBe('https://example200.com/e/a');
    expect(candidates[1].url).toBe('https://example201.com/e/b');
  });

  test('parseCandidateUrl handles bare host:port and rejects schemes/relative paths', () => {
    expect(parseCandidateUrl('example200.com:8443/e/a')).toEqual({
      hostname: 'example200.com',
      url: 'https://example200.com:8443/e/a',
    });
    expect(parseCandidateUrl('localhost:8443/e/a')).toEqual({
      hostname: 'localhost',
      url: 'https://localhost:8443/e/a',
    });
    expect(parseCandidateUrl('example200.com')).toEqual({
      hostname: 'example200.com',
      url: 'https://example200.com/',
    });

    const invalidCandidates = [
      'ftp:21',
      'javascript:123',
      'data:123',
      'mailto:user@example200.com',
      'https://user:pass@example200.com/e/a',
      '/e/abc',
      './x',
      '../x',
      '?x',
      '#x',
    ];
    for (const candidate of invalidCandidates) {
      expect(parseCandidateUrl(candidate)).toBeUndefined();
    }
  });

  test('extractHostCandidates masks userinfo URLs before linkify matching', () => {
    expect(extractHostCandidates('https://user:pass@example200.com/e/a')).toEqual([]);
    expect(
      extractHostCandidates('see https://user:pass@example200.com/e/a and https://example201.com/x')
    ).toEqual([
      { hostname: 'example201.com', url: 'https://example201.com/x' },
    ]);
    expect(extractHostCandidates('mailto:user@example200.com')).toEqual([]);
  });

  test('extractHostCandidates keeps URLs with @ in path or query', () => {
    expect(extractHostCandidates('https://example200.com/e/@handle')).toEqual([
      { hostname: 'example200.com', url: 'https://example200.com/e/@handle' },
    ]);
    expect(extractHostCandidates('https://example200.com/e/a?email=user@example.org')).toEqual([
      { hostname: 'example200.com', url: 'https://example200.com/e/a?email=user@example.org' },
    ]);
  });

  test('extractHostCandidates finds bare host:port URLs via fallback scanner', () => {
    expect(extractHostCandidates('mirror: example200.com:8443/e/a')).toEqual([
      { hostname: 'example200.com', url: 'https://example200.com:8443/e/a' },
    ]);
  });
});

describe('mirror_extract rule evaluation', () => {
  test('selector + text_regex + host_pattern extracts target href from multiline HTML with ads', () => {
    const html = `
      <html><body>
        <div class="ad"><a href="https://ads.example001.com/promo">Sponsored</a></div>
        <div class="links">
          <a href="https://example201.com/other">Mirror Two</a>
          <a href="https://example200.com/e/target">Watch</a>
        </div>
      </body></html>
    `;
    const rules: MirrorExtractRule[] = [
      {
        name: 'target-link',
        selector: 'a',
        text_regex: '^Watch$',
        host_pattern: '^example\\d+\\.com$',
      },
    ];

    const result = extractMirrorTarget(html, rules);
    expect(result).toEqual({
      hostname: 'example200.com',
      url: 'https://example200.com/e/target',
      ruleName: 'target-link',
    });
  });

  test('selector extraction preserves query params and decodes HTML entities once', () => {
    const urlCases: Array<[string, string]> = [
      ['https://example200.com/e/a?not=2', 'https://example200.com/e/a?not=2'],
      ['https://example200.com/e/a?copy=2', 'https://example200.com/e/a?copy=2'],
      ['https://example200.com/e/a?reg=2', 'https://example200.com/e/a?reg=2'],
      ['https://example200.com/e/a?para=2', 'https://example200.com/e/a?para=2'],
      ['https://example200.com/e/a?x=1&amp;y=2', 'https://example200.com/e/a?x=1&y=2'],
      ['https://example200.com/e/a?x=1&y=2', 'https://example200.com/e/a?x=1&y=2'],
      ['https://example200.com/e/a?x=1&amp;amp;y=2', 'https://example200.com/e/a?x=1&amp;y=2'],
    ];

    for (const [href, expected] of urlCases) {
      const html = `<html><body><a class="mirror" href="${href}">Watch</a></body></html>`;
      const result = extractMirrorTarget(html, [
        { selector: '.mirror', host_pattern: '^example200\\.com$' },
      ]);
      expect(result?.hostname).toBe('example200.com');
      expect(result?.url).toBe(expected);
    }
  });

  test('no-selector extraction preserves query params and decodes HTML entities once', () => {
    const urlCases: Array<[string, string]> = [
      ['https://example200.com/e/a?not=2', 'https://example200.com/e/a?not=2'],
      ['https://example200.com/e/a?copy=2', 'https://example200.com/e/a?copy=2'],
      ['https://example200.com/e/a?reg=2', 'https://example200.com/e/a?reg=2'],
      ['https://example200.com/e/a?para=2', 'https://example200.com/e/a?para=2'],
      ['https://example200.com/e/a?x=1&amp;y=2', 'https://example200.com/e/a?x=1&y=2'],
      ['https://example200.com/e/a?x=1&y=2', 'https://example200.com/e/a?x=1&y=2'],
      ['https://example200.com/e/a?x=1&amp;amp;y=2', 'https://example200.com/e/a?x=1&amp;y=2'],
    ];

    for (const [rawUrl, expected] of urlCases) {
      const html = `<html><body><p>${rawUrl}</p></body></html>`;
      const result = extractMirrorTarget(html, [
        { host_pattern: '^example200\\.com$' },
      ]);
      expect(result?.hostname).toBe('example200.com');
      expect(result?.url).toBe(expected);
    }
  });

  test('script extraction keeps HTML entities literal', () => {
    const html =
      "<html><body><script>var MIRROR = 'https:\\/\\/example200.com\\/e\\/a?not=2&amp;x=1&amp;amp;y=2';</script></body></html>";
    const result = extractMirrorTarget(html, [
      {
        selector: 'script',
        pattern: '/var\\s+MIRROR\\s*=\\s*["\']([^"\']+)["\']/i',
        host_pattern: '^example200\\.com$',
      },
    ]);
    expect(result?.hostname).toBe('example200.com');
    expect(result?.url).toBe('https://example200.com/e/a?not=2&amp;x=1&amp;amp;y=2');
  });

  test('base64 decoded URL with entity-like query params is not corrupted', () => {
    const html =
      '<html><body><script>var DATA = "aHR0cHM6Ly9leGFtcGxlMjAwLmNvbS9lL2E/bm90PTImY29weT0yJmFtcDt4PTE=";</script></body></html>';
    const result = extractMirrorTarget(html, [
      {
        selector: 'script',
        pattern: '/var\\s+DATA\\s*=\\s*"([^"]+)"/',
        host_pattern: '^example200\\.com$',
      },
    ]);
    expect(result?.hostname).toBe('example200.com');
    expect(result?.url).toBe('https://example200.com/e/a?not=2&copy=2&amp;x=1');
  });

  test('selector extracts bare host:port href via fallback scanner', () => {
    const html = '<html><body><a class="mirror" href="example200.com:8443/e/a">Watch</a></body></html>';
    const result = extractMirrorTarget(html, [{ selector: '.mirror' }]);
    expect(result?.hostname).toBe('example200.com');
    expect(result?.url).toBe('https://example200.com:8443/e/a');
  });

  test('protocol-optional bare domains work for common/new gTLDs', () => {
    for (const host of ['example201.xyz', 'example202.top', 'example203.site']) {
      const html = `<html><body><a href="${host}/e/a">Mirror</a></body></html>`;
      const result = extractMirrorTarget(html, [
        { selector: 'a', host_pattern: `^${host.replace(/\./g, '\\.')}$` },
      ]);
      expect(result?.hostname).toBe(host);
      expect(result?.url).toBe(`https://${host}/e/a`);
    }
  });

  test('selector + text_regex + host_pattern works on minified single-line HTML', () => {
    const html =
      '<html><body><div class=ad><a href="https://ads.example001.com/promo">Sponsored</a></div>' +
      '<a href="https://example201.com/other">Mirror Two</a>' +
      '<a href="https://example200.com/e/target">Watch</a></body></html>';
    const rules: MirrorExtractRule[] = [
      { selector: 'a', text_regex: '/^Watch$/', host_pattern: '/^example\\d+\\.com$/' },
    ];

    const result = extractMirrorTarget(html, rules);
    expect(result?.hostname).toBe('example200.com');
    expect(result?.url).toBe('https://example200.com/e/target');
  });

  test('script extraction reads escaped URL as text without executing JavaScript', () => {
    delete (globalThis as Record<string, unknown>).__mirrorExtractExecuted;
    const html =
      '<html><body><script>' +
      'globalThis.__mirrorExtractExecuted = true;' +
      'var MIRROR = \'https:\\/\\/example200.com\\/e\\/abc123\';' +
      '</script></body></html>';
    const rules: MirrorExtractRule[] = [
      {
        selector: 'script',
        pattern: '/var\\s+MIRROR\\s*=\\s*["\']([^"\']+)["\']/i',
        host_pattern: '^example\\d+\\.com$',
      },
    ];

    const result = extractMirrorTarget(html, rules);
    expect(result?.hostname).toBe('example200.com');
    expect(result?.url).toBe('https://example200.com/e/abc123');
    expect((globalThis as Record<string, unknown>).__mirrorExtractExecuted).toBeUndefined();
  });

  test('multiple URLs in JSON-LD select target by host_pattern (formatted and minified)', () => {
    const rules: MirrorExtractRule[] = [
      {
        selector: 'script[type="application/ld+json"]',
        host_pattern: '^example200\\.com$',
      },
    ];
    const prettyHtml = `
      <html><head>
        <script type="application/ld+json">
        {
          "url": "https://example201.com/a",
          "mirror": "https://example200.com/e/abc123",
          "other": "https://example202.com/b"
        }
        </script>
      </head></html>
    `;
    const minifiedHtml =
      '<html><head><script type="application/ld+json">' +
      '{"url":"https://example201.com/a","mirror":"https://example200.com/e/abc123",' +
      '"other":"https://example202.com/b"}' +
      '</script></head></html>';

    expect(extractMirrorTarget(prettyHtml, rules)?.url).toBe('https://example200.com/e/abc123');
    expect(extractMirrorTarget(minifiedHtml, rules)?.url).toBe('https://example200.com/e/abc123');
  });

  test('popup script with multiple URLs selects target in arbitrary order by host_pattern', () => {
    const rules: MirrorExtractRule[] = [{ selector: 'script', host_pattern: '^example200\\.com$' }];
    const html =
      '<html><body><script>' +
      'var a="https://ads.example001.com/x";' +
      'var b="https://example201.com/y";' +
      'var target="https://example200.com/e/abc123";' +
      'var c="https://example202.com/z";' +
      '</script></body></html>';

    const result = extractMirrorTarget(html, rules);
    expect(result?.hostname).toBe('example200.com');
    expect(result?.url).toBe('https://example200.com/e/abc123');
  });

  test('regex literal vs plain string, capture group vs full match, and N-char segment pattern', () => {
    const html =
      '<html><body><script>var MIRROR = "https:\\/\\/example200.com\\/e\\/abc123";</script></body></html>';
    const selectors = [{ selector: 'script' }];

    const literalCapture = extractMirrorTarget(html, [
      {
        ...selectors[0],
        pattern: '/MIRROR\\s*=\\s*["\']([^"\']+)["\']/i',
        host_pattern: '^example\\d+\\.com$',
      },
    ]);
    expect(literalCapture?.hostname).toBe('example200.com');

    const plainCapture = extractMirrorTarget(html, [
      {
        ...selectors[0],
        pattern: 'MIRROR\\s*=\\s*"([^"]+)"',
        host_pattern: '^example\\d+\\.com$',
      },
    ]);
    expect(plainCapture?.hostname).toBe('example200.com');

    const plainHtml =
      '<html><body><script>var MIRROR = "https://example200.com/e/abc123";</script></body></html>';
    const fullMatch = extractMirrorTarget(plainHtml, [
      {
        ...selectors[0],
        pattern: 'https://example200\\.com/e/[a-z0-9]+',
      },
    ]);
    expect(fullMatch?.url).toBe('https://example200.com/e/abc123');

    const ncharSegment = extractMirrorTarget(html, [
      {
        ...selectors[0],
        pattern: 'MIRROR[\\s\\S]{0,250}',
        host_pattern: '^example\\d+\\.com$',
      },
    ]);
    expect(ncharSegment?.hostname).toBe('example200.com');
  });

  test('global regex collects all matches and does not leak lastIndex state', () => {
    const html =
      '<html><body><script>' +
      'var a="https://ads.example001.com/x";' +
      'var target="https://example200.com/e/abc123";' +
      '</script></body></html>';
    const rule: MirrorExtractRule = {
      selector: 'script',
      pattern: '/https?:\\/\\/[^"\']+/g',
      host_pattern: '^example200\\.com$',
    };

    const first = extractMirrorTarget(html, [rule]);
    const second = extractMirrorTarget(html, [rule]);
    expect(first?.hostname).toBe('example200.com');
    expect(second?.hostname).toBe('example200.com');
    expect(second?.url).toBe('https://example200.com/e/abc123');
  });

  test('base64 encoded URL in captured segment is decoded automatically', () => {
    const html =
      '<html><body><script>var DATA = "aHR0cHM6Ly9leGFtcGxlMjAwLmNvbS9lL2FiYzEyMw==";</script></body></html>';
    const result = extractMirrorTarget(html, [
      {
        selector: 'script',
        pattern: '/var\\s+DATA\\s*=\\s*"([^"]+)"/',
        host_pattern: '^example\\d+\\.com$',
      },
    ]);

    expect(result?.hostname).toBe('example200.com');
    expect(result?.url).toBe('https://example200.com/e/abc123');
  });

  test('base64 encoded bare domain is decoded automatically', () => {
    const html = '<html><body><script>var DATA = "ZXhhbXBsZTIwMS5jb20=";</script></body></html>';
    const result = extractMirrorTarget(html, [
      {
        selector: 'script',
        pattern: 'var\\s+DATA\\s*=\\s*"([^"]+)"',
        host_pattern: '^example\\d+\\.com$',
      },
    ]);

    expect(result?.hostname).toBe('example201.com');
    expect(result?.url).toBe('https://example201.com/');
  });

  test('base64 token with escaped slash is decoded without truncation', () => {
    const html =
      '<html><body><script>var DATA = "aHR0cHM6Ly9leGFtcGxlMjAwLmNvbS9lL2E\\/Yj1j";</script></body></html>';
    const result = extractMirrorTarget(html, [
      {
        selector: 'script',
        pattern: '/var\\s+DATA\\s*=\\s*"([^"]+)"/',
        host_pattern: '^example\\d+\\.com$',
      },
    ]);

    expect(result?.hostname).toBe('example200.com');
    expect(result?.url).toBe('https://example200.com/e/a?b=c');
  });

  test('ambiguous plain hosts do not fall back to Base64', () => {
    const base64Host203 = 'aHR0cHM6Ly9leGFtcGxlMjAzLmNvbS9lL3o=';
    const html =
      '<html><body><script>' +
      'var A="https://example201.com/e/a";' +
      'var B="https://example202.com/e/b";' +
      `var C="${base64Host203}";` +
      '</script></body></html>';
    const result = extractMirrorTarget(html, [
      {
        selector: 'script',
        host_pattern: '^example\\d+\\.com$',
      },
    ]);

    expect(result).toBeUndefined();
  });

  test('base64url unpadded token with URL-safe characters decodes automatically', () => {
    const html =
      '<html><body><script>var DATA = "aHR0cHM6Ly9leGFtcGxlMjAyLmNvbS9lLz9xPT8_Pw";</script></body></html>';
    const result = extractMirrorTarget(html, [
      {
        selector: 'script',
        pattern: '/var\\s+DATA\\s*=\\s*"([^"]+)"/',
        host_pattern: '^example202\\.com$',
      },
    ]);

    expect(result?.hostname).toBe('example202.com');
  });

  test('ambiguous multiple unique hosts produce no result and do not pick randomly', () => {
    const html =
      '<html><body><a href="https://example200.com/e/a">One</a>' +
      '<a href="https://example201.com/e/b">Two</a></body></html>';
    const result = extractMirrorTarget(html, [
      {
        selector: 'a',
        host_pattern: '^example\\d+\\.com$',
      },
    ]);

    expect(result).toBeUndefined();
  });

  test('base64 malformed or non-text payloads are ignored', () => {
    const nonTextToken = 'AAECAwQFBgcICQoLDA0ODxAREhM=';
    const malformedLengthToken = 'AAAAAAAAAAAAAAAAA';
    const html =
      '<html><body><script>' +
      `var BAD1 = "${nonTextToken}";` +
      `var BAD2 = "${malformedLengthToken}";` +
      '</script></body></html>';
    const result = extractMirrorTarget(html, [
      {
        selector: 'script',
        pattern: '/var\\s+BAD\\d\\s*=\\s*"([^"]+)"/g',
        host_pattern: '^example\\d+\\.com$',
      },
    ]);

    expect(result).toBeUndefined();
  });

  test('rules are evaluated in order and first rule with a unique target wins', () => {
    const html =
      '<html><body>' +
      '<a class="first" href="https://example201.com/first">First</a>' +
      '<a class="second" href="https://example200.com/second">Second</a>' +
      '</body></html>';
    const result = extractMirrorTarget(html, [
      { selector: '.first', host_pattern: '^example\\d+\\.com$' },
      { selector: '.second', host_pattern: '^example\\d+\\.com$' },
    ]);

    expect(result?.hostname).toBe('example201.com');
    expect(result?.url).toBe('https://example201.com/first');
  });

  test('no selector scans whole document HTML', () => {
    const html =
      '<html><body><script>var u="https:\\u002F\\u002Fexample200.com\\u002Fe\\u002Fabc";</script></body></html>';
    const result = extractMirrorTarget(html, [{ host_pattern: '^example200\\.com$' }]);

    expect(result?.hostname).toBe('example200.com');
    expect(result?.url).toBe('https://example200.com/e/abc');
  });

  test('empty or missing rules return undefined', () => {
    expect(extractMirrorTarget('<html><body>https://example200.com/</body></html>', undefined)).toBeUndefined();
    expect(extractMirrorTarget('<html><body>https://example200.com/</body></html>', [])).toBeUndefined();
  });

  test('invalid selector or host_pattern does not produce a result', () => {
    const html = '<html><body><a href="https://example200.com/e/a">Watch</a></body></html>';
    expect(
      extractMirrorTarget(html, [{ selector: 'a[', host_pattern: '^example200\\.com$' }])
    ).toBeUndefined();
    expect(
      extractMirrorTarget(html, [{ selector: 'a', host_pattern: '[invalid' }])
    ).toBeUndefined();
  });
});

describe('mirror_extract in HttpResolver.resolve()', () => {
  const scriptExtractRule: MirrorExtractRule = {
    name: 'script-mirror',
    selector: 'script',
    pattern: '/var\\s+MIRROR\\s*=\\s*["\']([^"\']+)["\']/i',
    host_pattern: '^example\\d+\\.com$',
  };

  test('explicit rule wins over probe_text + JS redirect early exit and final page is probed', async () => {
    const config = makeConfig({
      processing: { redirectDepth: 10, parallel: 1 },
      skip_text: [],
      contentProbe: { enabled: true },
    });
    const resolver = new HttpResolver(config);
    const probe = new ContentProbe(config);

    const startBody = `<html><body>
      <div id="FINAL_PROBE">Probe text present on intermediate</div>
      <script>
        var MIRROR = 'https:\\/\\/example200.com\\/e\\/abc123';
        location.replace("https://decoy.example001.com/fake");
      </script>
    </body></html>`;
    const targetBody = '<html><body><div id="FINAL_PROBE">Final target page</div></body></html>';

    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(startBody))
      .mockResolvedValueOnce(makeHtmlResponse(targetBody));

    const site = {
      last_known_mirror: 'example001.com',
      probe_text: ['FINAL_PROBE'],
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/e/abc123', false, site, site.probe_text);

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example200.com');
    expect(result.finalUrl).toBe('https://example200.com/e/abc123');
    expect(result.probeTextMatchedBeforeJsRedirect).toBeUndefined();
    expect(result.redirectChain).toHaveLength(2);
    expect(result.redirectChain[0].url).toBe('https://example001.com/e/abc123');
    expect(result.redirectChain[0].location).toBe('https://example200.com/e/abc123');
    expect(result.redirectChain[1].url).toBe('https://example200.com/e/abc123');
    expect(result.finalBody).toContain('Final target page');
    expect(await probe.verify(site.probe_text, result.finalBody)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('probe_text is checked against final target page, not intermediate page', async () => {
    const config = makeConfig({
      processing: { redirectDepth: 10, parallel: 1 },
      skip_text: [],
      contentProbe: { enabled: true },
    });
    const resolver = new HttpResolver(config);
    const probe = new ContentProbe(config);

    const startBody = `<html><body>
      <div>PROBE_ONLY_ON_START</div>
      <script>var MIRROR = 'https:\\/\\/example200.com\\/e\\/abc123';</script>
    </body></html>`;
    const targetBody = '<html><body><div>Final target without probe</div></body></html>';

    jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(startBody))
      .mockResolvedValueOnce(makeHtmlResponse(targetBody));

    const site = {
      last_known_mirror: 'example001.com',
      probe_text: ['PROBE_ONLY_ON_START'],
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/', false, site, site.probe_text);

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example200.com');
    expect(result.finalBody).not.toContain('PROBE_ONLY_ON_START');
    expect(await probe.verify(site.probe_text, result.finalBody)).toBe(false);
  });

  test('ambiguous extracted hosts do not cause a redirect', async () => {
    const config = makeConfig({ processing: { redirectDepth: 10, parallel: 1 }, skip_text: [] });
    const resolver = new HttpResolver(config);
    const body =
      '<html><body><script>var A="https://example200.com/e/a";var B="https://example201.com/e/b";</script></body></html>';

    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(body));

    const site = {
      last_known_mirror: 'example001.com',
      mirror_extract: [{ selector: 'script', host_pattern: '^example\\d+\\.com$' }],
    };
    const result = await resolver.resolve('https://example001.com/', false, site);

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example001.com');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('self-redirect extracted from the same URL is not followed in a loop', async () => {
    const config = makeConfig({ processing: { redirectDepth: 10, parallel: 1 }, skip_text: [] });
    const resolver = new HttpResolver(config);
    const body = `<html><body><script>var MIRROR = 'https:\\/\\/example200.com\\/';</script></body></html>`;

    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(body));

    const site = {
      last_known_mirror: 'example200.com',
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example200.com/', false, site);

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example200.com');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('redirectDepth stops loops caused by extraction', async () => {
    const config = makeConfig({ processing: { redirectDepth: 2, parallel: 1 }, skip_text: [] });
    const resolver = new HttpResolver(config);
    const page = (url: string) =>
      `<html><body><script>var MIRROR = '${url.replace(/\//g, '\\/')}';</script></body></html>`;

    jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockImplementation(async (urlArg: unknown) => {
        const url = String(urlArg);
        if (url.includes('example200.com')) {
          return makeHtmlResponse(page('https://example201.com/'));
        }
        if (url.includes('example201.com')) {
          return makeHtmlResponse(page('https://example200.com/'));
        }
        return makeHtmlResponse(page('https://example200.com/'));
      });

    const site = {
      last_known_mirror: 'example001.com',
      mirror_extract: [{ selector: 'script', pattern: '/var\\s+MIRROR\\s*=\\s*["\']([^"\']+)["\']/i' }],
    };
    const result = await resolver.resolve('https://example001.com/', false, site);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Exceeded max redirect depth');
  });

  test('without mirror_extract, existing JS redirect early-exit behavior is unchanged', async () => {
    const config = makeConfig({ processing: { redirectDepth: 10, parallel: 1 }, skip_text: [] });
    const resolver = new HttpResolver(config);
    const body = `<html><body>
      <div>NO_RULE_PROBE</div>
      <script>location.replace("https://decoy.example001.com/fake")</script>
    </body></html>`;

    jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(body));

    const result = await resolver.resolve(
      'https://example001.com/',
      false,
      { last_known_mirror: 'example001.com' },
      ['NO_RULE_PROBE']
    );

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example001.com');
    expect(result.probeTextMatchedBeforeJsRedirect).toBe(true);
  });

  test('explicit rule overrides skip_text and follows extracted target', async () => {
    const skipPhrase = 'This domain is for sale';
    const config = makeConfig({
      processing: { redirectDepth: 10, parallel: 1 },
      skip_text: [skipPhrase],
    });
    const resolver = new HttpResolver(config);

    const startBody = `<html><body>${skipPhrase}<script>var MIRROR = 'https:\\/\\/example200.com\\/e\\/abc123';</script></body></html>`;
    const targetBody = '<html><body><div>Target page</div></body></html>';
    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(startBody))
      .mockResolvedValueOnce(makeHtmlResponse(targetBody));

    const site = {
      last_known_mirror: 'example001.com',
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/', false, site);

    expect(result.success).toBe(true);
    expect(result.skippedByText).toBeUndefined();
    expect(result.finalHost).toBe('example200.com');
    expect(result.finalUrl).toBe('https://example200.com/e/abc123');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('non-matching rule preserves skip_text behavior', async () => {
    const skipPhrase = 'This domain is for sale';
    const config = makeConfig({
      processing: { redirectDepth: 10, parallel: 1 },
      skip_text: [skipPhrase],
    });
    const resolver = new HttpResolver(config);
    const body = `<html><body>${skipPhrase}<script>var OTHER = 'https:\\/\\/example201.com\\/e\\/abc';</script></body></html>`;

    jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(body));

    const site = {
      last_known_mirror: 'example001.com',
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/', false, site);

    expect(result.success).toBe(false);
    expect(result.skippedByText).toBe(skipPhrase);
    expect(result.shouldTriggerHeuristic).toBe(true);
  });

  test('explicit rule wins over meta refresh redirect', async () => {
    const config = makeConfig({ processing: { redirectDepth: 10, parallel: 1 }, skip_text: [] });
    const resolver = new HttpResolver(config);

    const startBody = `<html><head>
      <meta http-equiv="refresh" content="0;URL=https://example201.com/meta">
    </head><body>
      <script>var MIRROR = 'https:\\/\\/example200.com\\/e\\/abc123';</script>
    </body></html>`;
    const targetBody = '<html><body><div>Extracted target</div></body></html>';
    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(startBody))
      .mockResolvedValueOnce(makeHtmlResponse(targetBody));

    const site = {
      last_known_mirror: 'example001.com',
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/', false, site);

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example200.com');
    expect(result.finalUrl).toBe('https://example200.com/e/abc123');
    expect(result.redirectChain[0].location).toBe('https://example200.com/e/abc123');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('non-matching rule falls back to probe_text + JS early exit', async () => {
    const config = makeConfig({ processing: { redirectDepth: 10, parallel: 1 }, skip_text: [] });
    const resolver = new HttpResolver(config);
    const body = `<html><body>
      <div>FALLBACK_PROBE</div>
      <script>
        var SOMETHING = 'https:\\/\\/example201.com\\/e\\/x';
        location.replace("https://decoy.example001.com/fake");
      </script>
    </body></html>`;

    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(body));

    const site = {
      last_known_mirror: 'example001.com',
      probe_text: ['FALLBACK_PROBE'],
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/', false, site, site.probe_text);

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example001.com');
    expect(result.probeTextMatchedBeforeJsRedirect).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('extracts from application/xhtml+xml response', async () => {
    const config = makeConfig({ processing: { redirectDepth: 10, parallel: 1 }, skip_text: [] });
    const resolver = new HttpResolver(config);
    const startBody = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
      <script>var MIRROR = 'https:\\/\\/example200.com\\/e\\/xhtml';</script>
    </body></html>`;
    const targetBody = '<html><body><div>XHTML target</div></body></html>';
    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeFakeResponse(200, startBody, { 'content-type': 'application/xhtml+xml; charset=utf-8' }))
      .mockResolvedValueOnce(makeHtmlResponse(targetBody));

    const site = {
      last_known_mirror: 'example001.com',
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/', false, site);

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example200.com');
    expect(result.finalUrl).toBe('https://example200.com/e/xhtml');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('extracts from mixed-case Text/HTML content type', async () => {
    const config = makeConfig({ processing: { redirectDepth: 10, parallel: 1 }, skip_text: [] });
    const resolver = new HttpResolver(config);
    const startBody = `<html><body>
      <script>var MIRROR = 'https:\\/\\/example200.com\\/e\\/mixed';</script>
    </body></html>`;
    const targetBody = '<html><body><div>Mixed-case target</div></body></html>';
    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeFakeResponse(200, startBody, { 'content-type': 'Text/HTML; charset=utf-8' }))
      .mockResolvedValueOnce(makeHtmlResponse(targetBody));

    const site = {
      last_known_mirror: 'example001.com',
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/', false, site);

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example200.com');
    expect(result.finalUrl).toBe('https://example200.com/e/mixed');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  test('text/plain response is not processed by mirror_extract', async () => {
    const config = makeConfig({ processing: { redirectDepth: 10, parallel: 1 }, skip_text: [] });
    const resolver = new HttpResolver(config);
    const body = `<script>var MIRROR = 'https:\\/\\/example200.com\\/e\\/plain';</script>`;
    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeFakeResponse(200, body, { 'content-type': 'text/plain; charset=utf-8' }));

    const site = {
      last_known_mirror: 'example001.com',
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/', false, site);

    expect(result.success).toBe(true);
    expect(result.finalHost).toBe('example001.com');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('final target is still rejected by skip_text after explicit mirror_extract redirect', async () => {
    const skipPhrase = 'This domain is for sale';
    const config = makeConfig({
      processing: { redirectDepth: 10, parallel: 1 },
      skip_text: [skipPhrase],
    });
    const resolver = new HttpResolver(config);

    const startBody =
      "<html><body><script>var MIRROR = 'https:\\/\\/example200.com\\/e\\/abc123';</script></body></html>";
    const targetBody = `<html><body><p>${skipPhrase}</p></body></html>`;
    const fetchSpy = jest.spyOn(resolver as any, 'fetchWithRetry')
      .mockResolvedValueOnce(makeHtmlResponse(startBody))
      .mockResolvedValueOnce(makeHtmlResponse(targetBody));

    const site = {
      last_known_mirror: 'example001.com',
      mirror_extract: [scriptExtractRule],
    };
    const result = await resolver.resolve('https://example001.com/', false, site);

    expect(result.success).toBe(false);
    expect(result.skippedByText).toBe(skipPhrase);
    expect(result.finalHost).toBe('example200.com');
    expect(result.finalUrl).toBe('https://example200.com/e/abc123');
    expect(result.shouldTriggerHeuristic).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
