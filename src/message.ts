import type { FetchMessageObject, MessageAddressObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import type { AddressObject, ParsedMail } from 'mailparser';

import {
  assess,
  htmlToTextWithLinks,
  sanitizeText,
  stripInvisible,
  type HtmlWithLinks,
  type SecurityAssessment,
} from './analyze.js';
import { collectAttachments, type AttachmentCandidate } from './attachments.js';
import { DECEPTIVE_LINK, hasDeceptiveLink } from './links.js';

/**
 * Per-field caps. One oversized header must not be able to eat the whole result
 * budget on its own — a 2 MB Subject is legal MIME.
 */
const SUBJECT_MAX = 2000;
const ADDRESS_MAX = 4000;
/** Flags one summary carries, and the length of each. A keyword is an atom. */
const FLAGS_MAX = 50;
const FLAG_MAX = 64;
const FLAG_ATOM = /^\\?[A-Za-z0-9$_.-]{1,64}$/;

/**
 * Whether a string is a Message-ID this server will pass on: angle-bracketed,
 * bounded, and free of whitespace, control and invisible characters.
 *
 * Both halves matter. The ids go into the `references` list of the metadata
 * block outside the fence, and into the In-Reply-To and References headers of
 * a draft. `[^\s<>]` refused whitespace and nothing else, so an id carrying an
 * escape sequence or a directional override was a handle nobody could see
 * whole.
 */
export function isMessageId(value: string): boolean {
  return /^<[^\s<>]{1,255}>$/.test(value) && stripInvisible(value) === value;
}

export interface MessageSummary {
  uid: number;
  subject: string;
  from: string;
  to: string;
  date: string | undefined;
  size: number | undefined;
  flags: string[];
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  hasAttachments: boolean;
}

/** Projection of an envelope fetch. Every string here came from the sender. */
export function summarize(message: FetchMessageObject): MessageSummary {
  const envelope = message.envelope;
  const flags = [...(message.flags ?? [])];
  return {
    uid: message.uid,
    subject: sanitizeText(envelope?.subject ?? '(no subject)', SUBJECT_MAX),
    from: sanitizeText(formatEnvelopeAddresses(envelope?.from), ADDRESS_MAX),
    to: sanitizeText(formatEnvelopeAddresses(envelope?.to), ADDRESS_MAX),
    date: isoDate(envelope?.date ?? message.internalDate),
    size: message.size,
    // A keyword is set by whoever has write access to the folder — on a shared
    // mailbox, a colleague — and reached the model as it came. An atom is
    // passed through as the handle it is; anything else is cleaned like a
    // subject, and the list is bounded.
    flags: flags
      .slice(0, FLAGS_MAX)
      .map((flag) =>
        FLAG_ATOM.test(flag) ? flag : sanitizeText(flag, FLAG_MAX)
      ),
    seen: flags.includes('\\Seen'),
    flagged: flags.includes('\\Flagged'),
    answered: flags.includes('\\Answered'),
    hasAttachments: collectAttachments(message.bodyStructure).length > 0,
  };
}

/** imapflow hands back a Date, but a malformed header can leave a raw string. */
function isoDate(value: Date | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function formatEnvelopeAddresses(
  addresses: ReadonlyArray<MessageAddressObject> | undefined
): string {
  if (addresses === undefined || addresses.length === 0) return '(none)';
  return addresses
    .map((entry) => {
      const address = entry.address ?? '(no address)';
      return entry.name === undefined || entry.name === ''
        ? address
        : `${entry.name} <${address}>`;
    })
    .join(', ');
}

function formatParsedAddresses(
  value: AddressObject | AddressObject[] | undefined
): string {
  if (value === undefined) return '(none)';
  const list = Array.isArray(value) ? value : [value];
  const text = list.map((entry) => entry.text).join(', ');
  return text === '' ? '(none)' : text;
}

export interface RenderedMessage {
  /** Server-side facts and verdicts. Safe to present as this server's voice. */
  metadata: {
    uid: number;
    date: string | undefined;
    messageId: string | undefined;
    /** The References/In-Reply-To chain, for reconstructing the conversation. */
    references: string[];
    security: SecurityAssessment;
    attachments: Array<
      Pick<AttachmentCandidate, 'partId' | 'filename' | 'contentType' | 'size'>
    >;
  };
  /** Headers and body, written by the sender. */
  content: string;
}

/**
 * Parses a raw message and splits it into what this server knows and what the
 * sender wrote.
 *
 * The split is the whole point: the metadata block can be trusted because the
 * server produced it, and everything in `content` gets fenced by the caller so
 * the model can tell where the server stops speaking.
 */
export async function renderMessage(
  uid: number,
  source: Buffer,
  trustedAuthservId?: string,
  linkSchemes: ReadonlySet<string> = new Set()
): Promise<RenderedMessage> {
  const parsed: ParsedMail = await simpleParser(source, {
    // Attachments are fetched deliberately, one at a time, through the policy
    // in attachments.ts. Parsing them here would pull every byte into memory
    // for a call that only wants the text.
    skipImageLinks: true,
    // mailparser fills `text` from the HTML when there is no text/plain part,
    // and does so without regard for what the recipient sees: a
    // `display:none` element arrives as body text. Left empty, bodyTextOf
    // falls back to htmlToText, which drops it.
    skipHtmlToText: true,
  });

  const body = bodyTextOf(parsed, linkSchemes);
  const text = sanitizeText(body.text);
  // The subject as shown, capped: the raw header is bounded only by the
  // parser's head limit, and every heuristic below scans it. The body without
  // link destinations: "Open in browser <https://…>" is how a newsletter
  // starts, not an instruction to visit anything — a URL the sender printed as
  // text is still there, and still counts.
  const security = assess(
    `${sanitizeText(parsed.subject ?? '', SUBJECT_MAX)}\n${sanitizeText(body.plain)}`,
    headerValue(parsed, 'authentication-results'),
    trustedAuthservId
  );
  if (hasDeceptiveLink(body.links)) security.suspicious.push(DECEPTIVE_LINK);

  const content = [
    `From: ${sanitizeText(formatParsedAddresses(parsed.from), ADDRESS_MAX)}`,
    `To: ${sanitizeText(formatParsedAddresses(parsed.to), ADDRESS_MAX)}`,
    parsed.cc === undefined
      ? undefined
      : `Cc: ${sanitizeText(formatParsedAddresses(parsed.cc), ADDRESS_MAX)}`,
    `Subject: ${sanitizeText(parsed.subject ?? '(no subject)', SUBJECT_MAX)}`,
    '',
    text,
  ]
    .filter((line): line is string => line !== undefined)
    .join('\n');

  return {
    metadata: {
      uid,
      date: dateOf(parsed),
      // Sender-chosen, and it lands in the metadata block *outside* the
      // fence — the one part of the result the model is told is ours. It is
      // either a Message-ID exactly as written or absent: cleaning one up
      // would hand out a handle the mail server has never seen.
      messageId: messageIdOf(parsed),
      references: threadIdsOf({
        ...(parsed.references === undefined
          ? {}
          : { references: parsed.references }),
        ...(parsed.inReplyTo === undefined
          ? {}
          : { inReplyTo: parsed.inReplyTo }),
      }),
      security,
      attachments: [],
    },
    content,
  };
}

function messageIdOf(parsed: ParsedMail): string | undefined {
  const id = parsed.messageId?.trim();
  return id !== undefined && isMessageId(id) ? id : undefined;
}

const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];
const RFC_5322_DATE =
  /^(?:[A-Za-z]{3}\s*,\s*)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(?:[+-]\d{4}|[A-Za-z]{1,5})?$/;

/**
 * The message's own Date header, or nothing.
 *
 * mailparser answers an unparseable Date with the current time, which would be
 * reported as when the mail was sent, and the JS parser rolls `31 Feb` over to
 * 3 March. So the raw header is read, its calendar fields are checked against
 * the calendar, and only then is it converted.
 */
function dateOf(parsed: ParsedMail): string | undefined {
  const line = parsed.headerLines.find(
    (entry) => entry.key.toLowerCase() === 'date'
  )?.line;
  if (line === undefined) return undefined;
  const value = line
    .slice(line.indexOf(':') + 1)
    .replace(/\r?\n[ \t]*/g, ' ')
    .replace(/\([^()]*\)/g, ' ')
    .trim();
  const match = RFC_5322_DATE.exec(value);
  if (match === null) return undefined;
  const [day, month, year, hour, minute, second] = [
    Number(match[1]),
    MONTHS.indexOf((match[2] as string).toLowerCase()),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6] ?? 0),
  ] as [number, number, number, number, number, number];
  if (month < 0 || hour > 23 || minute > 59 || second > 59) return undefined;
  if (day < 1 || day > new Date(Date.UTC(year, month + 1, 0)).getUTCDate()) {
    return undefined;
  }
  return isoDate(new Date(value));
}

/**
 * Prefers the plain-text part, falls back to converting the HTML one.
 *
 * mailparser's own `text` fallback is deliberately not used: it keeps content
 * the recipient never sees, which is precisely where an instruction meant only
 * for the model would be parked.
 */
function bodyTextOf(
  parsed: ParsedMail,
  linkSchemes: ReadonlySet<string>
): Pick<HtmlWithLinks, 'text' | 'plain' | 'links'> {
  if (typeof parsed.text === 'string' && parsed.text.trim() !== '') {
    return { text: parsed.text, plain: parsed.text, links: [] };
  }
  if (typeof parsed.html === 'string' && parsed.html !== '') {
    return htmlToTextWithLinks(parsed.html, linkSchemes);
  }
  const none = '(no text content)';
  return { text: none, plain: none, links: [] };
}

function headerValue(parsed: ParsedMail, name: string): string | undefined {
  const value = parsed.headers.get(name);
  if (typeof value === 'string') return value;
  if (Array.isArray(value))
    return value.filter((v) => typeof v === 'string').join('\n');
  return undefined;
}

/** Whitespace-separated ids: an In-Reply-To may carry more than one. */
function splitIds(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).flatMap((entry) =>
    entry.split(/\s+/)
  );
}

/**
 * Message-IDs from the References/In-Reply-To chain, for thread reconstruction.
 * Bounded: a long-running thread accumulates hundreds of them, and each one
 * becomes a search term.
 */
export function threadIdsOf(parsed: {
  messageId?: string | undefined;
  references?: string | string[] | undefined;
  inReplyTo?: string | undefined;
}): string[] {
  const all = [
    ...splitIds(parsed.references),
    ...splitIds(parsed.inReplyTo),
    ...splitIds(parsed.messageId),
  ].filter(isMessageId);
  // The newest ones: a reply's own parent is at the end of the chain.
  return [...new Set(all)].slice(-50);
}
