import type { ShownLink } from './analyze.js';
import { misleads } from './compose-body.js';

/**
 * The name under which a link whose text misleads about its destination is
 * reported in `security.suspicious`.
 */
export const DECEPTIVE_LINK = 'deceptive-link';

/**
 * Whether any shown link says something about its destination that is not
 * true — text naming another host or address, formatting that hides what the
 * text says, an internationalised domain — or carries a userinfo, the
 * `https://bank.example@attacker.example/` shape that puts a trusted name in
 * front of the real host.
 *
 * The rule is the one `save_draft` applies to the links it renders, imported
 * rather than restated: a mail that arrives and a draft that leaves are judged
 * by the same reading of the same text. It lives outside `analyze.ts` because
 * the extraction child loads that module, and the child may not import a
 * sibling by value.
 */
export function hasDeceptiveLink(links: readonly ShownLink[]): boolean {
  return links.some(({ text, destination }) => {
    const url = URL.parse(destination);
    if (url === null) return true;
    if (url.username !== '' || url.password !== '') return true;
    if (text === '') return false;
    // misleads compares a mailto link with the one address it names, so the
    // headers of RFC 6068 (`?subject=…`) are not part of what it is given.
    const href =
      url.protocol === 'mailto:' ? `mailto:${url.pathname}` : destination;
    try {
      return misleads(text, href);
    } catch {
      return true;
    }
  });
}
