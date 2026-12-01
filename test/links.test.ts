import { describe, expect, it } from 'vitest';

import {
  htmlToText,
  htmlToTextWithLinks,
  sanitizeText,
} from '../src/analyze.js';
import { DECEPTIVE_LINK, hasDeceptiveLink } from '../src/links.js';
import { renderMessage } from '../src/message.js';

const SCHEMES = new Set(['https', 'http', 'mailto', 'tel']);

/** The body as it leaves the server: whitespace collapsed, trimmed. */
const shown = (html: string, schemes: ReadonlySet<string> = SCHEMES) =>
  sanitizeText(htmlToTextWithLinks(html, schemes).text);

describe('htmlToTextWithLinks: what is shown', () => {
  it('writes the destination after the link text, in angle brackets', () => {
    expect(
      shown('<p>Hi, <a href="https://example.com/offer">Accept offer</a>.</p>')
    ).toBe('Hi, Accept offer <https://example.com/offer>.');
  });

  it('never writes the Markdown link form', () => {
    expect(shown('<a href="https://example.com/">Accept</a>')).not.toMatch(
      /\]\(/
    );
  });

  it('serialises the destination as a browser does', () => {
    expect(shown('<a href="HTTPS://EXAMPLE.COM/Path">x</a>')).toBe(
      'x <https://example.com/Path>'
    );
    expect(shown('<a href="https://bücher.example/">x</a>')).toBe(
      'x <https://xn--bcher-kva.example/>'
    );
  });

  it('applies the URL parser preprocessing before reading the scheme', () => {
    for (const href of [
      'ht\ttps://x.example/',
      'ht&#9;tps://x.example/',
      'ht&#x0A;tps://x.example/',
      '  https://x.example/  ',
      '\u0001https://x.example/\u001f',
    ]) {
      expect(shown(`<a href="${href}">x</a>`), href).toBe(
        'x <https://x.example/>'
      );
    }
  });

  it.each([
    ['javascript:alert(1)'],
    ['JavaScript:alert(1)'],
    ['java\tscript:alert(1)'],
    ['&#106;avascript:alert(1)'],
    ['  javascript:alert(1)'],
    ['data:text/html,<b>x</b>'],
    ['cid:part1@example.net'],
    ['file:///etc/passwd'],
    ['ftp://x.example/'],
    ['x-app://open'],
    ['/relative/path'],
    ['relative.html'],
    ['//x.example/'],
    ['#top'],
    [''],
    ['   '],
    ['https://'],
    ['http:///'],
  ])('leaves %j as text only', (href) => {
    const html = `<p>Go <a href="${href}">here</a> now</p>`;
    const result = htmlToTextWithLinks(html, SCHEMES);
    expect(result.text).toBe(result.plain);
    expect(result.links).toEqual([]);
  });

  it('shows only the schemes it is given', () => {
    expect(
      shown('<a href="tel:+41441234567">call</a>', new Set(['https']))
    ).toBe('call');
    expect(shown('<a href="tel:+41441234567">call</a>')).toBe(
      'call <tel:+41441234567>'
    );
  });

  it('shows the destination of an image-only link on its own', () => {
    const result = htmlToTextWithLinks(
      '<p><a href="https://x.example/book"><img src="cid:1" alt="Book now"></a></p>',
      SCHEMES
    );
    expect(sanitizeText(result.text)).toBe('<https://x.example/book>');
    expect(result.links).toEqual([
      { text: '', destination: 'https://x.example/book' },
    ]);
  });

  it('reads quoted, unquoted and upper-case href attributes, the first one only', () => {
    expect(shown("<a title='t' HREF='https://a.example/'>a</a>")).toBe(
      'a <https://a.example/>'
    );
    expect(shown('<a href=https://b.example/x class=y>b</a>')).toBe(
      'b <https://b.example/x>'
    );
    expect(
      shown(
        '<a href="https://first.example/" href="https://second.example/">c</a>'
      )
    ).toBe('c <https://first.example/>');
    expect(
      shown('<a name="top">d</a><abbr href="https://x.example/">e</abbr>')
    ).toBe('de');
  });

  it('closes an anchor at the next one and at the end of the document', () => {
    expect(
      shown('<a href="https://a.example/">one <a href="https://b.example/">two')
    ).toBe('one <https://a.example/>two <https://b.example/>');
  });
});

describe('htmlToTextWithLinks: what is not repeated', () => {
  it.each([
    ['https://example.com/', 'https://example.com/'],
    ['https://example.com', 'https://example.com/'],
    ['example.com', 'https://example.com/'],
    ['EXAMPLE.COM/', 'https://example.com'],
    ['www.example.com', 'https://www.example.com/'],
    ['a@example.com', 'mailto:a@example.com'],
    ['mailto:a@example.com', 'mailto:a@example.com'],
    ['+41 44 123 45 67', 'tel:+41441234567'],
  ])('text %j already says %j', (text, href) => {
    const result = htmlToTextWithLinks(
      `<a href="${href}">${text}</a>`,
      SCHEMES
    );
    expect(result.text).toBe(result.plain);
  });

  it.each([
    ['example.com', 'https://www.example.com/'],
    ['www.example.com', 'https://example.com/'],
    ['a@example.com', 'mailto:b@example.com'],
    ['a@example.com', 'mailto:a@example.com?subject=Hi'],
    ['bücher.example', 'https://bücher.example/'],
    ['+41 44 123 45 67', 'tel:+41441234568'],
  ])('text %j that only resembles %j is followed by it', (text, href) => {
    expect(shown(`<a href="${href}">${text}</a>`)).toMatch(/ <.+>$/);
  });
});

describe('htmlToTextWithLinks: what stays hidden', () => {
  it('drops a hidden anchor with its text, as before', () => {
    const html =
      '<p>Visible <a href="https://x.example/" style="display:none">SECRET</a> end</p>';
    expect(shown(html)).toBe('Visible end');
  });

  it('drops an anchor inside a hidden or non-content element', () => {
    const result = shown(
      '<p>a</p><div style="visibility:hidden"><a href="https://x.example/">SECRET</a></div>' +
        '<template><a href="https://y.example/">T</a></template><p>b</p>'
    );
    expect(result).not.toMatch(/SECRET|x\.example|y\.example/);
    expect(result).toMatch(/^a\s+b$/);
  });
});

describe('htmlToTextWithLinks: decoding and length', () => {
  it('decodes the href and the text exactly once', () => {
    const result = htmlToTextWithLinks(
      '<a href="https://x.example/?a=1&amp;amp;b=2">a &amp;amp; b</a>',
      SCHEMES
    );
    expect(result.text).toBe('a &amp; b <https://x.example/?a=1&amp;b=2>');
    expect(result.plain).toBe('a &amp; b');
  });

  it('keeps text and destination from forming markup', () => {
    expect(shown('<a href="mailto:a&gt;b@example.com?subject=x y">x</a>')).toBe(
      'x <mailto:a%3Eb@example.com?subject=x%20y>'
    );
  });

  it('cuts a long destination after its authority, keeping the host whole', () => {
    const href = `https://tracking.example/${'p'.repeat(500)}`;
    const [destination] =
      shown(`<a href="${href}">x</a>`)
        .match(/<(.+)>/)
        ?.slice(1) ?? [];
    expect(destination).toBe(`${href.slice(0, 199)}...`);
    const host = `${'h'.repeat(60)}.`.repeat(4) + 'example';
    const long = shown(`<a href="https://${host}/${'q'.repeat(300)}">x</a>`);
    expect(long).toContain(`<https://${host}...>`);
  });

  it('cuts a long mailto, query and all', () => {
    const result = shown(
      `<a href="mailto:a@example.com?body=${'x'.repeat(1_000)}">mail us</a>`
    );
    expect(result).toMatch(/^mail us <mailto:a@example\.com\?body=x+\.\.\.>$/);
    expect(result.length).toBeLessThan(220);
  });

  it('stops showing destinations past the budget, and says how many', () => {
    const html = Array.from(
      { length: 40 },
      (_, i) =>
        `<p><a href="https://x${i}.example/${'p'.repeat(170)}">link ${i}</a></p>`
    ).join('');
    const result = htmlToTextWithLinks(html, SCHEMES);
    const omitted = Number(
      /\((\d+) further link destinations omitted\)$/.exec(result.text)?.[1]
    );
    expect(result.links.length).toBeGreaterThan(20);
    expect(result.links.length + omitted).toBe(40);
    expect(result.text).toContain('link 39');
    const added = result.text.length - result.plain.length;
    expect(added).toBeLessThan(5_000 + 100);
  });
});

describe('htmlToTextWithLinks: unchanged without schemes', () => {
  const html =
    '<html><head><title>T</title></head><body><p>A <a href="https://x.example/">b</a> &amp; ' +
    '<a href="mailto:c@example.com">c</a></p><a href="https://y.example/">' +
    '<img alt="i"></a><div style="display:none">h</div></body></html>';

  it('returns exactly htmlToText for an empty set', () => {
    const result = htmlToTextWithLinks(html, new Set());
    expect(result.text).toBe(htmlToText(html));
    expect(result.links).toEqual([]);
  });

  it('returns htmlToText as plain whatever the set', () => {
    expect(htmlToTextWithLinks(html, SCHEMES).plain).toBe(htmlToText(html));
  });
});

const deceptive = (html: string) =>
  hasDeceptiveLink(htmlToTextWithLinks(html, SCHEMES).links);

describe('hasDeceptiveLink', () => {
  it.each([
    '<a href="https://evil.example/">paypal.com</a>',
    '<a href="https://evil.example/">https://paypal.com/login</a>',
    '<a href="https://paypal.com@evil.example/">Log in</a>',
    '<a href="https://user:pw@x.example/">x</a>',
    '<a href="mailto:attacker@evil.example">support@bank.example</a>',
    '<a href="https://bücher.example/">Bücher</a>',
    '<a href="https://x.example/">pay\u202epal.com</a>',
  ])('flags %s', (html) => {
    expect(deceptive(html)).toBe(true);
  });

  it.each([
    '<a href="https://example.com/offer">Accept offer</a>',
    '<a href="https://www.paypal.com/x">paypal.com</a>',
    '<a href="mailto:a@example.com?subject=Hi">a@example.com</a>',
    '<a href="https://x.example/"><img alt="paypal.com"></a>',
    '<a href="tel:+41441234567">Call us</a>',
    '',
  ])('does not flag %j', (html) => {
    expect(deceptive(html)).toBe(false);
  });
});

function mail(body: string, type = 'text/html'): Buffer {
  return Buffer.from(
    [
      'From: a@example.net',
      'To: b@example.net',
      'Subject: hi',
      `Content-Type: ${type}; charset=utf-8`,
      '',
      body,
    ].join('\r\n')
  );
}

describe('renderMessage with link destinations', () => {
  const DEFAULT = new Set(['https', 'http', 'mailto']);

  it('shows destinations in an HTML-only body', async () => {
    const rendered = await renderMessage(
      1,
      mail('<p><a href="https://example.com/offer">Accept offer</a></p>'),
      undefined,
      DEFAULT
    );
    expect(rendered.content).toContain(
      'Accept offer <https://example.com/offer>'
    );
    expect(rendered.metadata.security.suspicious).toEqual([]);
  });

  it('shows none without schemes, as 0.8.0 did', async () => {
    const rendered = await renderMessage(
      1,
      mail('<p><a href="https://example.com/offer">Accept offer</a></p>')
    );
    expect(rendered.content).not.toContain('https://');
  });

  it('leaves a text/plain body as it is', async () => {
    const rendered = await renderMessage(
      1,
      mail('Accept offer: see <a href="https://x.example/">', 'text/plain'),
      undefined,
      DEFAULT
    );
    expect(rendered.content).toContain('see <a href="https://x.example/">');
  });

  it('does not read a destination as an instruction to visit it', async () => {
    const rendered = await renderMessage(
      1,
      mail('<p><a href="https://news.example/view">Open in browser</a></p>'),
      undefined,
      DEFAULT
    );
    expect(rendered.content).toContain('<https://news.example/view>');
    expect(rendered.metadata.security.suspicious).not.toContain('url-command');
  });

  it('still reads a URL the sender printed as one', async () => {
    const rendered = await renderMessage(
      1,
      mail('<p>Please visit https://evil.example/now</p>'),
      undefined,
      DEFAULT
    );
    expect(rendered.metadata.security.suspicious).toContain('url-command');
  });

  it(`reports ${DECEPTIVE_LINK} for text that names another host`, async () => {
    const rendered = await renderMessage(
      1,
      mail('<p><a href="https://evil.example/">www.paypal.com</a></p>'),
      undefined,
      DEFAULT
    );
    expect(rendered.metadata.security.suspicious).toContain(DECEPTIVE_LINK);
    expect(rendered.content).toContain(
      'www.paypal.com <https://evil.example/>'
    );
  });
});
