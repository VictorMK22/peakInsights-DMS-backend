import axios from "axios";
import { parseTokenResponse } from "./zohoCalendarService";

// Every Zoho call goes through this instance so a stalled Zoho API fails
// after 15 s instead of hanging the whole serverless invocation.
const zohoHttp = axios.create({ timeout: 15_000 });
// Attachment / inline-image downloads can be larger — allow a bit longer.
const DOWNLOAD_TIMEOUT_MS = 30_000;

// ═════════════════════════════════════════════════════════════════
// ZOHO MAIL API CLIENT
// ═════════════════════════════════════════════════════════════════
// Docs: https://www.zoho.com/mail/help/api/
//
// Required env vars:
//   ZOHO_CLIENT_ID
//   ZOHO_CLIENT_SECRET
//   ZOHO_REDIRECT_URI        — e.g. https://yourdomain.com/api/integrations/zoho/callback
//   ZOHO_ACCOUNTS_DOMAIN     — region-specific, defaults to accounts.zoho.com
//                              (EU: accounts.zoho.eu, IN: accounts.zoho.in,
//                              AU: accounts.zoho.com.au, JP: accounts.zoho.jp —
//                              use whichever matches where your Zoho org is hosted)
//   ZOHO_MAIL_API_DOMAIN     — defaults to mail.zoho.com (same region rule)
// ═════════════════════════════════════════════════════════════════

const ACCOUNTS_DOMAIN = process.env.ZOHO_ACCOUNTS_DOMAIN || "accounts.zoho.com";
const MAIL_API_DOMAIN = process.env.ZOHO_MAIL_API_DOMAIN || "mail.zoho.com";
const CLIENT_ID = process.env.ZOHO_CLIENT_ID;
const CLIENT_SECRET = process.env.ZOHO_CLIENT_SECRET;
const REDIRECT_URI = process.env.ZOHO_REDIRECT_URI;

// Read-only — we only ever need to see mail, never send through the
// staff member's own account (outbound already goes through our SMTP).
const SCOPES = [
  "ZohoMail.accounts.READ",
  "ZohoMail.folders.READ",
  "ZohoMail.messages.READ",
].join(",");

export const isZohoConfigured = () =>
  Boolean(CLIENT_ID && CLIENT_SECRET && REDIRECT_URI);

export function buildZohoAuthUrl(state: string): string {
  const params = new URLSearchParams({
    client_id: CLIENT_ID || "",
    response_type: "code",
    redirect_uri: REDIRECT_URI || "",
    scope: SCOPES,
    access_type: "offline", // required to receive a refresh token
    prompt: "consent", // required every time to actually get a refresh token back
    state,
  });
  return `https://${ACCOUNTS_DOMAIN}/oauth/v2/auth?${params.toString()}`;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number; // seconds
}

export async function exchangeCodeForTokens(
  code: string,
): Promise<TokenResponse> {
  const res = await zohoHttp.post(
    `https://${ACCOUNTS_DOMAIN}/oauth/v2/token`,
    null,
    {
      params: {
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        grant_type: "authorization_code",
      },
    },
  );
  return parseTokenResponse(res.data);
}

export async function refreshZohoAccessToken(
  refreshToken: string,
): Promise<TokenResponse> {
  const res = await zohoHttp.post(
    `https://${ACCOUNTS_DOMAIN}/oauth/v2/token`,
    null,
    {
      params: {
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        grant_type: "refresh_token",
      },
    },
  );
  return parseTokenResponse(res.data);
}

const authHeader = (accessToken: string) => ({
  Authorization: `Zoho-oauthtoken ${accessToken}`,
});

/** Returns the Zoho "accountId" (needed for every other call) + primary email. */
export async function fetchZohoAccount(
  accessToken: string,
): Promise<{ accountId: string; emailAddress: string }> {
  const res = await zohoHttp.get(`https://${MAIL_API_DOMAIN}/api/accounts`, {
    headers: authHeader(accessToken),
  });
  const account = res.data?.data?.[0];
  if (!account) throw new Error("No Zoho Mail account found for this token");
  return {
    accountId: String(account.accountId),
    emailAddress: (
      account.primaryEmailAddress ||
      account.mailboxAddress ||
      ""
    ).toLowerCase(),
  };
}

export interface ZohoFolder {
  folderId: string;
  folderName: string;
  folderType?: string; // e.g. "Inbox", "Sent"
}

export async function listFolders(
  accessToken: string,
  accountId: string,
): Promise<ZohoFolder[]> {
  const res = await zohoHttp.get(
    `https://${MAIL_API_DOMAIN}/api/accounts/${accountId}/folders`,
    { headers: authHeader(accessToken) },
  );
  return res.data?.data ?? [];
}

export interface ZohoMessageSummary {
  messageId: string;
  subject: string;
  fromAddress: string;
  /** Sender's display name as Zoho reports it (original casing), if any. */
  senderName?: string;
  toAddress: string;
  ccAddress?: string; // other recipients — a client can be on the Cc line
  receivedTime: string; // epoch millis as string
  /** Zoho's `sentDateInGMT`. UNRELIABLE: shifted by the mailbox account's timezone offset. Use receivedTime for real times; this is only kept for the legacy dedupe fingerprint. */
  sentTime?: string;
  /** Whether the mailbox owner has opened it in Zoho. undefined = Zoho didn't say. */
  isRead?: boolean;
  hasAttachment: boolean;
}

/**
 * Zoho reports read state as "1"/"0" on the list endpoint and "read"/"unread"
 * on the search endpoint. Anything else (missing, "") means we don't know —
 * callers must treat that as "not known to be read", never as read.
 */
export const parseZohoRead = (v: unknown): boolean | undefined => {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "1" || s === "read" || s === "true") return true;
  if (s === "0" || s === "unread" || s === "false") return false;
  return undefined;
};

/**
 * Zoho sends flags as the STRINGS "0"/"1", and Boolean("0") is true — which
 * made every email look like it had attachments. If the field is missing
 * entirely we assume it might, rather than silently skipping real ones.
 */
const zohoFlag = (v: unknown): boolean =>
  v === undefined || v === null
    ? true
    : v === true || v === 1 || v === "1" || v === "true";

export async function listMessages(
  accessToken: string,
  accountId: string,
  folderId: string,
  sinceEpochMs: number,
  limit = 50,
  start = 1, // 1-based offset, for paging back through older mail
): Promise<ZohoMessageSummary[]> {
  const res = await zohoHttp.get(
    `https://${MAIL_API_DOMAIN}/api/accounts/${accountId}/messages/view`,
    {
      headers: authHeader(accessToken),
      params: {
        folderId,
        limit,
        start,
        sortBy: "date",
        sortorder: false, // newest first
      },
    },
  );
  const messages: any[] = res.data?.data ?? [];
  return messages
    .filter((m) => Number(m.receivedTime) > sinceEpochMs)
    .map((m) => ({
      messageId: String(m.messageId),
      subject: m.subject || "(no subject)",
      fromAddress: (m.fromAddress || "").toLowerCase(),
      senderName:
        typeof m.sender === "string" && m.sender.trim()
          ? m.sender.trim()
          : undefined,
      toAddress: (m.toAddress || "").toLowerCase(),
      ccAddress: (m.ccAddress || "").toLowerCase(),
      receivedTime: String(m.receivedTime),
      sentTime: m.sentDateInGMT ? String(m.sentDateInGMT) : undefined,
      isRead: parseZohoRead(m.status),
      hasAttachment: zohoFlag(m.hasAttachment),
    }));
}

export async function getMessageContent(
  accessToken: string,
  accountId: string,
  folderId: string,
  messageId: string,
): Promise<string> {
  const res = await zohoHttp.get(
    `https://${MAIL_API_DOMAIN}/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/content`,
    { headers: authHeader(accessToken) },
  );
  // Zoho returns HTML content; callers can strip tags if a plain-text
  // preview is needed, but we store it as-is (same as our own SMTP emails).
  return res.data?.data?.content ?? "";
}

export interface ZohoAttachmentMeta {
  attachmentId: string;
  attachmentName: string;
  attachmentSize: number;
  contentType: string;
  /** Content-ID for images embedded in the HTML body (<img src="cid:...">), when Zoho reports one. */
  contentId?: string;
  /**
   * True for images embedded in the body (signatures, pasted pictures). Zoho
   * lists these separately (data.inline) and only when asked, and they are
   * downloaded from a different endpoint than normal attachments.
   */
  inline?: boolean;
}

/** Maps one entry of Zoho's attachment / inline list to our shape. */
const toAttachmentMeta = (a: any, inline: boolean): ZohoAttachmentMeta => ({
  attachmentId: String(a.attachmentId),
  attachmentName: a.attachmentName || a.fileName || (inline ? "image" : "attachment"),
  attachmentSize: Number(a.attachmentSize ?? a.size ?? 0),
  contentType:
    a.contentType ||
    a.attachmentContentType ||
    guessMimeType(a.attachmentName || a.fileName || ""),
  contentId: (a.cid || a.contentId || a.contentID || a.cId || undefined) as
    | string
    | undefined,
  inline,
});

export async function listMessageAttachments(
  accessToken: string,
  accountId: string,
  folderId: string,
  messageId: string,
): Promise<ZohoAttachmentMeta[]> {
  // includeInline defaults to FALSE in Zoho's API: without it, images embedded
  // in the body (email signatures, pasted pictures) are simply not returned,
  // so they were never stored and showed up as broken images.
  const res = await zohoHttp.get(
    `https://${MAIL_API_DOMAIN}/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/attachmentinfo`,
    { headers: authHeader(accessToken), params: { includeInline: true } },
  );
  // Zoho nests the lists under data.attachments / data.inline; accept a bare
  // array too.
  const raw = res.data?.data;
  const files: any[] = Array.isArray(raw) ? raw : (raw?.attachments ?? []);
  const inline: any[] = Array.isArray(raw) ? [] : (raw?.inline ?? []);

  const seen = new Set(files.map((a) => String(a.attachmentId)));
  return [
    ...files.map((a) => toAttachmentMeta(a, false)),
    // Never list the same file twice if Zoho repeats it in both lists.
    ...inline
      .filter((a) => !seen.has(String(a.attachmentId)))
      .map((a) => toAttachmentMeta(a, true)),
  ];
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  txt: "text/plain",
  zip: "application/zip",
};
/** Zoho doesn't always return a content type — infer it so images still render as images. */
const guessMimeType = (name: string) =>
  MIME_BY_EXT[name.split(".").pop()?.toLowerCase() ?? ""] ??
  "application/octet-stream";

export async function downloadAttachment(
  accessToken: string,
  accountId: string,
  folderId: string,
  messageId: string,
  attachmentId: string,
): Promise<Buffer> {
  const res = await zohoHttp.get(
    `https://${MAIL_API_DOMAIN}/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/attachments/${attachmentId}`,
    { headers: authHeader(accessToken), responseType: "arraybuffer", timeout: DOWNLOAD_TIMEOUT_MS },
  );
  return Buffer.from(res.data);
}

/**
 * Downloads an image embedded in a message body, by its Content-ID
 * (Zoho: GET …/messages/{id}/inline?contentId=…). Normal attachments use
 * downloadAttachment instead.
 */
export async function downloadInlineImage(
  accessToken: string,
  accountId: string,
  folderId: string,
  messageId: string,
  contentId: string,
  fileName?: string,
): Promise<Buffer> {
  const res = await zohoHttp.get(
    `https://${MAIL_API_DOMAIN}/api/accounts/${accountId}/folders/${folderId}/messages/${messageId}/inline`,
    {
      headers: authHeader(accessToken),
      params: { contentId, ...(fileName ? { fileName } : {}) },
      responseType: "arraybuffer",
      timeout: DOWNLOAD_TIMEOUT_MS,
    },
  );
  return Buffer.from(res.data);
}