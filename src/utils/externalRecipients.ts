import { stripLeakedMarkup } from "./leakedMarkup";
import { EmailLog } from "../models/EmailLog";
import { User } from "../models/User";

/**
 * Emailing people OUTSIDE the hub (customers, suppliers, anyone with an
 * address who is not a hub user), and the text used when forwarding.
 *
 * Guard rails, because this is the one path that lets mail leave the company
 * to an arbitrary address:
 *  - the address must be well formed (no header-injection characters);
 *  - it must NOT belong to a hub user — staff are emailed through the normal
 *    recipient rules (canSendTo), never around them via a typed address;
 *  - a few recipients per email and an hourly cap per sender;
 *  - an optional blocked-domain list (EMAIL_EXTERNAL_BLOCKED_DOMAINS);
 *  - EMAIL_EXTERNAL_ENABLED=false switches the whole feature off.
 */

export interface ExternalAddress {
  email: string;
  name?: string;
}

/** Most outside people on the Cc of one email. */
export const EXTERNAL_MAX_CC = 5;

const EXTERNAL_MAX_PER_HOUR =
  Number(process.env.EMAIL_EXTERNAL_MAX_PER_HOUR) || 30;

export const externalEmailEnabled = (): boolean =>
  String(process.env.EMAIL_EXTERNAL_ENABLED ?? "true").toLowerCase() !==
  "false";

const blockedDomains = (): string[] =>
  (process.env.EMAIL_EXTERNAL_BLOCKED_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);

// Deliberately plain: one "@", a dotted domain, no spaces / quotes / commas /
// angle brackets / control characters (those enable header injection).
const EMAIL_RX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

export const isValidExternalEmail = (raw: string): boolean =>
  raw.length <= 254 && !/[\r\n\0<>,;\s]/.test(raw) && EMAIL_RX.test(raw);

/** A display name safe to put in a header: no control characters, short. */
const cleanName = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const n = raw.replace(/[\u0000-\u001f\u007f<>"]/g, "").trim().slice(0, 80);
  return n || undefined;
};

/** Accepts an object, a JSON string (multipart bodies) or a bare address. */
export function parseExternalAddress(raw: unknown): ExternalAddress | null {
  if (raw === undefined || raw === null || raw === "") return null;
  let v: any = raw;
  if (typeof v === "string") {
    const s = v.trim();
    if (!s) return null;
    if (s.startsWith("{")) {
      try {
        v = JSON.parse(s);
      } catch {
        return { email: "" }; // malformed → rejected by validation below
      }
    } else {
      v = { email: s };
    }
  }
  if (typeof v !== "object") return { email: "" };
  const email = String(v.email ?? "").trim().toLowerCase();
  return { email, name: cleanName(v.name) };
}

/** A list of bare addresses: array, JSON array string, or comma/semicolon list. */
export function parseExternalEmailList(raw: unknown): string[] {
  let items: unknown[] = [];
  if (Array.isArray(raw)) items = raw;
  else if (typeof raw === "string" && raw.trim()) {
    const s = raw.trim();
    if (s.startsWith("[")) {
      try {
        const parsed = JSON.parse(s);
        items = Array.isArray(parsed) ? parsed : [s];
      } catch {
        items = [s];
      }
    } else {
      items = s.split(/[;,\s]+/);
    }
  }
  return [
    ...new Set(
      items
        .map((i) => String(i ?? "").trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

/**
 * Checks the outside people on one email. Returns an error message, or null
 * when everything is fine. `senderEmail` may not be emailed externally either
 * (pointless, and it would look like a loop).
 */
export async function validateExternalRecipients(opts: {
  to?: ExternalAddress | null;
  cc?: string[];
  senderEmail?: string;
}): Promise<string | null> {
  const all = [...(opts.to ? [opts.to.email] : []), ...(opts.cc ?? [])];
  if (!all.length) return null;

  if (!externalEmailEnabled()) {
    return "Emailing people outside the hub is switched off";
  }
  if ((opts.cc ?? []).length > EXTERNAL_MAX_CC) {
    return `You can add at most ${EXTERNAL_MAX_CC} outside people to the Cc`;
  }
  const blocked = blockedDomains();
  for (const addr of all) {
    if (!isValidExternalEmail(addr)) {
      return `"${addr.slice(0, 80)}" is not a valid email address`;
    }
    if (opts.senderEmail && addr === opts.senderEmail.toLowerCase()) {
      return "You can't email your own address";
    }
    const domain = addr.split("@")[1];
    if (blocked.some((b) => domain === b || domain.endsWith(`.${b}`))) {
      return `Emails to ${domain} are not allowed`;
    }
  }
  if (new Set(all).size !== all.length) {
    return "The same address is listed more than once";
  }

  // Staff are reached through the normal recipient rules, not a typed address.
  const staff = await User.find({
    email: { $in: all.map((a) => new RegExp(`^${escapeRx(a)}$`, "i")) },
  })
    .select("name email")
    .lean();
  if (staff.length) {
    return `${staff[0].email} belongs to ${staff[0].name} in the hub — pick them from the people list instead`;
  }
  return null;
}

const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Hourly cap on emails that leave the hub. Returns an error message or null. */
export async function checkExternalRateLimit(
  senderId: string,
): Promise<string | null> {
  if (EXTERNAL_MAX_PER_HOUR <= 0) return null;
  const recent = await EmailLog.countDocuments({
    senderId,
    $or: [
      { "externalRecipient.email": { $exists: true } },
      { externalCcEmails: { $exists: true, $not: { $size: 0 } } },
    ],
    createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
  });
  return recent >= EXTERNAL_MAX_PER_HOUR
    ? `You can send at most ${EXTERNAL_MAX_PER_HOUR} emails to outside people per hour`
    : null;
}

// ─── forwarding ────────────────────────────────────────────────────

const decodeEntities = (s: string) =>
  s
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/gi, "&");

/** Email bodies from synced mailboxes are HTML; outgoing text is plain. */
function toText(body: string): string {
  if (!body) return "";
  if (!/<\/?[a-z][\s\S]*?>/i.test(body)) return body;
  return decodeEntities(
    body
      .replace(/<(style|script|head|title)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function emailBodyToText(body: string): string {
  // Run after conversion too: decoding entities can bring tags back.
  return stripLeakedMarkup(toText(stripLeakedMarkup(body)));
}

export const FORWARD_NOTE_MAX = 2000;
const FORWARD_BODY_MAX = 5000; // what sendDirectUserEmail delivers

/**
 * The text of a forwarded email: the forwarder's own note, then a header block
 * built from the stored original (never from anything the client sent, so a
 * forward can't claim "From: CEO"), then the original text.
 */
export function buildForwardedBody(
  note: string,
  original: {
    fromName: string;
    fromEmail?: string;
    toLine: string;
    date: Date;
    subject: string;
    body: string;
  },
): string {
  const when = original.date.toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const header = [
    "---------- Forwarded message ----------",
    `From: ${original.fromName}${original.fromEmail ? ` <${original.fromEmail}>` : ""}`,
    `Date: ${when}`,
    `Subject: ${original.subject}`,
    `To: ${original.toLine}`,
    "",
  ].join("\n");
  const lead = note.trim() ? `${note.trim()}\n\n` : "";
  const room = Math.max(0, FORWARD_BODY_MAX - lead.length - header.length - 20);
  let text = emailBodyToText(original.body);
  if (text.length > room) text = `${text.slice(0, room)}\n[…truncated]`;
  return `${lead}${header}${text}`;
}