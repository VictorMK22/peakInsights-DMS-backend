import { Response } from "express";
import { AuthRequest } from "../types/auth";
import { ClientModel, SALES_STAGES, SalesStage } from "../models/Client";
import {
  ClientEmailModel,
  IClientEmailAttachment,
  IClientEmailCc,
} from "../models/ClientEmail";
import { DocumentModel } from "../models/Document";
import { User } from "../models/User";
import { SupervisorMapping } from "../models/SupervisorMapping";
import {
  sendClientAssignedEmail,
  sendDirectUserEmail,
} from "../services/emailService";
import { getLocalFileUrl } from "../middleware/upload";
import {
  presentAttachments,
  resolveCidImages,
} from "../services/emailAttachmentService";
import { withAuthorFallback } from "../services/departedStaffService";
import { createNotification } from "../services/notificationService";
import { notifyCeoOfSalesActivity } from "../utils/notifyCeo";
import { syncMyMailbox } from "../services/emailSyncService";
import { EmailIntegrationModel } from "../models/EmailIntegration";
import { getAccountantSupervisorIds } from "../utils/accountantSupervisors";
import mongoose, { PipelineStage } from "mongoose";
import { logClientActivity } from "../utils/clientAudit";
import { loadMailAttachments } from "../services/emailAttachmentService";
import { copyObjectInS3 } from "../services/s3Storage";
import { reportDeliveryFailure } from "../services/errorReportService";
import { clientLabel } from "../utils/clientLabel";
import {
  allClientAddresses,
  normalizeAdditionalEmails,
  isValidEmail,
} from "../utils/clientEmails";
import * as XLSX from "xlsx";

// ── helpers ───────────────────────────────────────────────────────

const isCEO = (r: AuthRequest) =>
  r.user!.role === "ceo" || r.user!.role === "tech";
const isSalesPerson = (r: AuthRequest) => r.user!.role === "sales_person";

/**
 * True when this request adds a PROSPECT — a lead that enters the sales
 * pipeline and goes through the stages before it is won:
 *   - a sales person always adds prospects;
 *   - the CEO adds a prospect only from the Sales workspace (`asLead: true`).
 * Anything else the CEO adds is an EXISTING client — one that was already
 * won before this system — so it skips the pipeline entirely.
 * (`asLead` arrives as a boolean in JSON and as "true" in the multipart import.)
 */
const addsProspect = (r: AuthRequest) =>
  isSalesPerson(r) ||
  (isCEO(r) && (r.body?.asLead === true || r.body?.asLead === "true"));

/**
 * Who may serve an existing / won client: an accountant or an accountant
 * supervisor (the CEO is also allowed, but that check needs the caller's id,
 * so each caller handles "self" itself).
 */
const canServeClient = (
  role: string,
  id: string,
  accountantSupervisorIds: Set<string>,
) => role === "accountant" || accountantSupervisorIds.has(id);

/**
 * A won / existing client is served by accountants (and accountant
 * supervisors, or the CEO personally) — never by the sales person who won it.
 * Given the user ids on a client, returns only the ones allowed to stay.
 */
const servingOnly = async (
  ids: string[],
  accountantSupervisorIds: Set<string>,
): Promise<string[]> => {
  if (ids.length === 0) return [];
  const users = await User.find({ _id: { $in: ids } })
    .select("role")
    .lean();
  return ids.filter((id) => {
    const u = users.find((x) => String(x._id) === id);
    return (
      !!u &&
      (u.role === "accountant" ||
        u.role === "ceo" ||
        canServeClient(u.role, id, accountantSupervisorIds))
    );
  });
};

/**
 * How a client is named in notifications and emails to staff: the company
 * (that is who the firm works for), falling back to the contact person's name
 * for clients that have no company recorded.
 */

/**
 * Emails a newly assigned accountant / supervisor. Best-effort: a mail
 * problem must never fail (or roll back) the assignment itself.
 */
const emailAssignee = async (
  assignee: { name: string; email?: string; role: string },
  assignerId: string,
  clients: { id: string; name: string }[],
) => {
  if (!assignee.email || clients.length === 0) return;
  try {
    const assigner = await User.findById(assignerId).select("name").lean();
    await sendClientAssignedEmail({
      assigneeName: assignee.name,
      assigneeTo: assignee.email,
      assigneeRole: assignee.role,
      assignerName: assigner?.name ?? "The CEO",
      clients,
    });
  } catch (err) {
    console.error("❌ client assignment email failed:", err);
  }
};

/** ccIds can arrive as an array (JSON), a JSON string, or one id (multipart). */
const parseIdList = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string" && v.trim()) {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.map(String) : [String(parsed)];
    } catch {
      return [v];
    }
  }
  return [];
};

/** Most colleagues one client email may copy (same cap as internal email). */
const MAX_CLIENT_EMAIL_CC = 10;

/** Attach fresh short-lived signed URLs to a set of stored attachments. */
const withSignedAttachmentUrls = (attachments: IClientEmailAttachment[] = []) =>
  attachments.map((a) => ({
    ...(typeof (a as any).toObject === "function" ? (a as any).toObject() : a),
    url: getLocalFileUrl(a.fileKey),
  }));

/** Check whether this user can access a client's data */
export const canAccess = async (
  clientId: string,
  userId: string,
  role: string,
): Promise<boolean> => {
  if (role === "ceo" || role === "tech") return true;
  const client = await ClientModel.findById(clientId).select("assignedTo");
  if (!client) return false;
  // Direct assignee
  if (client.assignedTo.some((id) => id.toString() === userId)) return true;
  // Supervisor whose subordinate is assigned
  if (role === "supervisor") {
    const maps = await SupervisorMapping.find({
      supervisorId: userId,
      status: "active",
    }).select("subordinateId");
    const subIds = maps.map((m) => m.subordinateId.toString());
    return client.assignedTo.some((id) => subIds.includes(id.toString()));
  }
  return false;
};

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * True when ANY client (whoever owns it) already has this email, or the same
 * name + company. Used to stop a sales person re-adding a client the CEO or
 * another rep already has — the caller must not reveal who owns the match.
 */
const clientAlreadyExists = async (
  name: string,
  company?: string,
  email?: string,
): Promise<boolean> => {
  const or: Record<string, unknown>[] = [];
  if (email?.trim()) or.push({ email: email.trim().toLowerCase() });
  or.push({
    name: new RegExp(`^${escapeRegex(name.trim())}$`, "i"),
    company: company?.trim()
      ? new RegExp(`^${escapeRegex(company.trim())}$`, "i")
      : { $in: [null, ""] },
  });
  return !!(await ClientModel.exists({ $or: or }));
};

// ═══════════════════════════════════════════════════════════════
// CLIENTS CRUD
// ═══════════════════════════════════════════════════════════════

export const createClient = async (req: AuthRequest, res: Response) => {
  // Two kinds of client can be added here (see addsProspect):
  //   - PROSPECTS — sales persons' leads, and the CEO's own leads from the
  //     Sales workspace (asLead: true). They enter the pipeline at "In
  //     Discussion" and are auto-assigned to whoever added them.
  //   - EXISTING clients — added by the CEO for clients won before this system
  //     existed. They skip the pipeline.
  if (!isCEO(req) && !isSalesPerson(req))
    return res.status(403).json({
      success: false,
      message: "Only CEO or a sales person can create clients",
    });
  try {
    const { name, email, phone, company, industry, address, notes } = req.body;
    const emailLabel = String(req.body.emailLabel ?? "").trim().slice(0, 40);
    if (email?.trim() && !isValidEmail(String(email).trim()))
      return res
        .status(400)
        .json({ success: false, message: "Enter a valid email address" });
    const extra = normalizeAdditionalEmails(req.body.additionalEmails, email);
    if (extra.error)
      return res.status(400).json({ success: false, message: extra.error });
    if (!name?.trim())
      return res
        .status(400)
        .json({ success: false, message: "Client name is required" });

    const salesPersonCreating = addsProspect(req);
    if (
      salesPersonCreating &&
      (await clientAlreadyExists(name, company, email))
    )
      return res.status(409).json({
        success: false,
        message:
          "A client with these details already exists. Ask the CEO if you need access to them.",
      });
    const client = await ClientModel.create({
      name: name.trim(),
      email,
      emailLabel: emailLabel || undefined,
      additionalEmails: extra.value.length ? extra.value : undefined,
      phone,
      company,
      industry,
      address,
      notes,
      notesUpdatedAt: notes?.trim() ? new Date() : undefined,
      notesUpdatedBy: notes?.trim() ? req.user!.userId : undefined,
      createdBy: req.user!.userId,
      assignedTo: salesPersonCreating ? [req.user!.userId] : [],
      assignedAt: salesPersonCreating ? new Date() : undefined,
      isSalesLead: salesPersonCreating,
      salesStage: salesPersonCreating ? "in_discussion" : undefined,
      salesStageHistory: salesPersonCreating
        ? [
            {
              stage: "in_discussion",
              changedBy: req.user!.userId,
              changedAt: new Date(),
            },
          ]
        : [],
    });
    await logClientActivity(req, {
      clientId: client._id as mongoose.Types.ObjectId,
      clientName: client.name,
      category: "client",
      action: "client_created",
      summary: `Created ${client.isSalesLead ? "lead" : "client"} "${client.name}"`,
    });
    res.status(201).json({ success: true, data: { client } });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// ═══════════════════════════════════════════════════════════════
// BULK IMPORT  POST /clients/import  (multipart, field "file")
// Accepts .xlsx / .xls / .csv. Every valid row becomes a client using
// exactly the same rules as createClient (sales persons' rows enter the
// pipeline as "in_discussion" and are auto-assigned to them).
// ═══════════════════════════════════════════════════════════════

const IMPORT_MAX_ROWS = 1000;

// Header → field. Headers are normalised (lowercase, letters/digits only)
// so "Client Name", "client_name" and "CLIENT NAME" all match.
const IMPORT_HEADER_ALIASES: Record<string, string[]> = {
  name: ["name", "clientname", "contactname", "fullname", "client", "contact"],
  email: ["email", "emailaddress", "mail"],
  phone: ["phone", "phonenumber", "mobile", "mobilenumber", "tel", "telephone"],
  company: ["company", "companyname", "organization", "organisation"],
  industry: ["industry", "sector"],
  address: ["address", "location"],
  notes: ["notes", "note", "comments", "remarks"],
};

const normaliseHeader = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, "");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const downloadClientImportTemplate = async (
  _req: AuthRequest,
  res: Response,
) => {
  try {
    const rows = [
      {
        Name: "Jane Wanjiku",
        Email: "jane@acme.co.ke",
        Phone: "+254 700 000 000",
        Company: "Acme Ltd.",
        Industry: "Finance",
        Address: "123 Main Street, Nairobi",
        Notes: "Referred by an existing client",
      },
    ];
    const ws = XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = [28, 28, 20, 24, 20, 34, 40].map((wch) => ({ wch }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Clients");
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="client-import-template.xlsx"',
    );
    res.send(buf);
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

export const importClients = async (req: AuthRequest, res: Response) => {
  if (!isCEO(req) && !isSalesPerson(req))
    return res.status(403).json({
      success: false,
      message: "Only CEO or a sales person can create clients",
    });
  try {
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file)
      return res
        .status(400)
        .json({ success: false, message: "Please choose an Excel or CSV file" });

    let records: Record<string, unknown>[];
    try {
      const wb = XLSX.read(file.buffer, { type: "buffer" });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      if (!sheet) throw new Error("empty");
      // raw:false → cells come back as the text Excel displays, so phone
      // numbers keep their leading zeros / "+" and dates stay readable.
      records = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
        defval: "",
        raw: false,
      });
    } catch {
      return res.status(400).json({
        success: false,
        message: "Could not read that file. Upload a valid .xlsx, .xls or .csv",
      });
    }

    if (records.length === 0)
      return res
        .status(400)
        .json({ success: false, message: "The file has no data rows" });
    if (records.length > IMPORT_MAX_ROWS)
      return res.status(400).json({
        success: false,
        message: `Too many rows (${records.length}). Maximum is ${IMPORT_MAX_ROWS} per upload`,
      });

    // Map the sheet's actual headers onto our fields.
    const headerToField: Record<string, string> = {};
    Object.keys(records[0]).forEach((h) => {
      const n = normaliseHeader(h);
      for (const [field, aliases] of Object.entries(IMPORT_HEADER_ALIASES)) {
        if (aliases.includes(n) && !Object.values(headerToField).includes(field)) {
          headerToField[h] = field;
          break;
        }
      }
    });
    if (!Object.values(headerToField).includes("name"))
      return res.status(400).json({
        success: false,
        message:
          'No "Name" column found. Download the template to see the expected columns',
      });

    const str = (v: unknown) => (v == null ? "" : String(v).trim());

    // Existing clients, for duplicate detection. Everyone is compared against
    // ALL clients, so a sales person can't re-add a client the CEO (or another
    // rep) already has. The skip reason stays generic on purpose — it must not
    // reveal who owns the existing record.
    const existing = await ClientModel.find({})
      .select("name company email")
      .lean();
    const keyOf = (name: string, company: string, email: string) =>
      email
        ? `e:${email.toLowerCase()}`
        : `n:${name.toLowerCase()}|${company.toLowerCase()}`;
    const seen = new Set(
      existing.map((c) => keyOf(c.name ?? "", c.company ?? "", c.email ?? "")),
    );

    const salesPersonCreating = addsProspect(req);
    const now = new Date();
    const docs: Record<string, unknown>[] = [];
    const skipped: { row: number; name: string; reason: string }[] = [];

    records.forEach((rec, i) => {
      const row = i + 2; // +1 for the header row, +1 for 1-based numbering
      const v: Record<string, string> = {};
      for (const [h, field] of Object.entries(headerToField))
        v[field] = str(rec[h]);

      // Skip fully blank rows silently
      if (Object.values(v).every((x) => !x)) return;

      if (!v.name) {
        skipped.push({ row, name: "", reason: "Name is missing" });
        return;
      }
      if (v.email && !EMAIL_RE.test(v.email)) {
        skipped.push({ row, name: v.name, reason: `Invalid email "${v.email}"` });
        return;
      }
      const key = keyOf(v.name, v.company ?? "", v.email ?? "");
      if (seen.has(key)) {
        skipped.push({
          row,
          name: v.name,
          reason: "Duplicate (already exists or repeated in file)",
        });
        return;
      }
      seen.add(key);

      docs.push({
        name: v.name,
        email: v.email || undefined,
        phone: v.phone || undefined,
        company: v.company || undefined,
        industry: v.industry || undefined,
        address: v.address || undefined,
        notes: v.notes || undefined,
        createdBy: req.user!.userId,
        assignedTo: salesPersonCreating ? [req.user!.userId] : [],
        assignedAt: salesPersonCreating ? now : undefined,
        isSalesLead: salesPersonCreating,
        salesStage: salesPersonCreating ? "in_discussion" : undefined,
        salesStageHistory: salesPersonCreating
          ? [
              {
                stage: "in_discussion",
                changedBy: req.user!.userId,
                changedAt: now,
              },
            ]
          : [],
      });
    });

    if (docs.length > 0) {
      const inserted = await ClientModel.insertMany(docs);
      for (const d of inserted)
        await logClientActivity(req, {
          clientId: d._id as mongoose.Types.ObjectId,
          clientName: String(d.name),
          category: "client",
          action: "client_imported",
          summary: `Imported client "${String(d.name)}" from spreadsheet`,
        });
    }

    res.status(201).json({
      success: true,
      data: { imported: docs.length, skipped },
    });
    return;
  } catch (err) {
    res.status(500).json({ success: false, message: "Import failed" });
    return;
  }
};

/**
 * The people whose clients the caller may look at (and therefore the only
 * people they may filter or group by):
 *   CEO            → null: anyone, no restriction
 *   supervisor     → themself + everyone they actively supervise
 *   everyone else  → just themself
 */
const browsableOwnerIds = async (
  req: AuthRequest,
): Promise<mongoose.Types.ObjectId[] | null> => {
  if (isCEO(req)) return null;
  const uid = new mongoose.Types.ObjectId(req.user!.userId);
  if (req.user!.role !== "supervisor") return [uid];
  const maps = await SupervisorMapping.find({
    supervisorId: uid,
    status: "active",
  }).select("subordinateId");
  return [uid, ...maps.map((m) => m.subordinateId)];
};

/** Mongo condition for a client nobody is assigned to. */
const UNASSIGNED_CONDITION = {
  $or: [{ assignedTo: { $exists: false } }, { assignedTo: { $size: 0 } }],
};

/** `filter` AND-ed with one more condition, without touching `filter`. */
const withCondition = (
  filter: Record<string, unknown>,
  condition: Record<string, unknown>,
): Record<string, unknown> => ({
  ...filter,
  $and: [...((filter.$and as Record<string, unknown>[]) ?? []), condition],
});

/**
 * Filter shared by the flat list (GET /clients) and the grouped list
 * (GET /clients/grouped): what the caller may see, narrowed by the
 * mine / sales / tab / search query params.
 */
const buildClientListFilter = (
  query: Record<string, string>,
  uid: mongoose.Types.ObjectId,
  owners: mongoose.Types.ObjectId[] | null,
  // Whose primary / secondary clients `accountantRole` means. The caller by
  // default; the person picked with `?assignee=` when the CEO (or a
  // supervisor, for their team) opens another accountant's list.
  roleSubject: mongoose.Types.ObjectId = uid,
): Record<string, unknown> => {
  const { search, salesStage, salesOnly, tab, mine, accountantRole } = query;
  const filter: Record<string, unknown> = {};

  // CEO: all clients. Supervisor: clients where they are directly assigned
  // OR any of their subordinates are. Everyone else: only their own.
  if (owners) filter.assignedTo = { $in: owners };

  // GET /clients?mine=true — only clients assigned to the caller. Lets the
  // CEO, working in the Sales or Accountant workspace, see just their own
  // book instead of every client in the company.
  if (mine === "true") filter.assignedTo = uid;

  // Sales pipeline filters — e.g. GET /clients?salesOnly=true&salesStage=won
  if (salesOnly === "true") filter.isSalesLead = true;
  if (salesStage) filter.salesStage = salesStage;

  const and: Record<string, unknown>[] = [];
  // GET /clients?tab=prospects|won — the CEO's two client lists:
  //   prospects → leads still in the pipeline (any stage but won, lost included)
  //   won       → won clients plus existing clients added before the pipeline
  if (tab === "prospects")
    and.push({ isSalesLead: true, salesStage: { $ne: "won" } });
  else if (tab === "won")
    and.push({ $or: [{ isSalesLead: { $ne: true } }, { salesStage: "won" }] });
  // GET /clients?accountantRole=primary|secondary — one person's clients
  // split by their part in serving them: the one primary accountant, or one of
  // the secondary accountants (on the client but not the primary). That
  // person is the caller, or whoever `?assignee=` names (already checked
  // against what the caller may look at — see checkAssignee).
  if (accountantRole === "primary" || accountantRole === "secondary") {
    and.push({ $or: [{ isSalesLead: { $ne: true } }, { salesStage: "won" }] });
    if (accountantRole === "primary")
      and.push({ allocatedAccountant: roleSubject });
    else
      and.push(
        { assignedTo: roleSubject },
        { allocatedAccountant: { $ne: roleSubject } },
      );
  }
  if (search)
    and.push({
      $or: [
        { name: { $regex: search, $options: "i" } },
        { company: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
      ],
    });
  if (and.length) filter.$and = and;
  return filter;
};

/** `?assignee=` value meaning "clients nobody is assigned to" (CEO only). */
const UNASSIGNED = "unassigned";

type AssigneeCheck =
  | {
      condition: Record<string, unknown> | null;
      /** The person asked for, when `?assignee=` named one (not "unassigned"). */
      id?: mongoose.Types.ObjectId;
    }
  | { error: { status: number; message: string } };

/**
 * Turns `?assignee=<userId | "unassigned">` into a Mongo condition, after
 * checking the caller may look at that person's clients: the CEO may look at
 * anyone; a supervisor only at themself and their active team; anyone else
 * only at themself.
 */
const checkAssignee = (
  raw: unknown,
  owners: mongoose.Types.ObjectId[] | null,
): AssigneeCheck => {
  if (raw === undefined || raw === "") return { condition: null };
  if (raw === UNASSIGNED) {
    return owners
      ? { error: { status: 403, message: "Access denied" } }
      : { condition: UNASSIGNED_CONDITION };
  }
  if (typeof raw !== "string" || !/^[a-f\d]{24}$/i.test(raw))
    return { error: { status: 400, message: "Invalid assignee" } };
  const id = new mongoose.Types.ObjectId(raw);
  if (owners && !owners.some((o) => o.equals(id)))
    return { error: { status: 403, message: "Access denied" } };
  return { condition: { assignedTo: id }, id };
};

// ── Won clients still waiting for an accountant ─────────────────
// The CEO's "Unassigned" view. A client is waiting when it is won (or an
// existing client) and has no primary accountant and nobody on it who can
// serve it. Its sales owner is the sales person on it — or, failing that, the
// one who created it — and is who the CEO chases, so the list is split by them.
const awaitingBase = async (): Promise<Record<string, unknown>> => {
  const [accountants, supervisorIds] = await Promise.all([
    User.find({ role: "accountant" }).select("_id").lean(),
    getAccountantSupervisorIds(),
  ]);
  const serving = [
    ...accountants.map((a) => a._id),
    ...[...supervisorIds].map((id) => new mongoose.Types.ObjectId(id)),
  ];
  return {
    allocatedAccountant: null,
    assignedTo: { $nin: serving },
    $or: [{ isSalesLead: { $ne: true } }, { salesStage: "won" }],
  };
};

/**
 * `?awaiting=` → a Mongo condition: "all" (every waiting client), a sales
 * person's id (the ones they own), or "none" (waiting clients with no sales
 * owner, e.g. existing clients the CEO added).
 */
const awaitingCondition = async (
  raw: string,
): Promise<Record<string, unknown> | { error: string }> => {
  const salesIds = (
    await User.find({ role: "sales_person" }).select("_id").lean()
  ).map((u) => u._id);
  const base = await awaitingBase();
  if (raw === "all") return base;
  if (raw === "none")
    return withCondition(base, {
      assignedTo: { $nin: salesIds },
      createdBy: { $nin: salesIds },
    });
  if (!/^[a-f\d]{24}$/i.test(raw)) return { error: "Invalid sales person" };
  const id = new mongoose.Types.ObjectId(raw);
  const others = salesIds.filter((s) => !s.equals(id));
  // Theirs: they are on it, or they created it and no other sales person is.
  return withCondition(base, {
    $or: [
      { assignedTo: id },
      { createdBy: id, assignedTo: { $nin: others } },
    ],
  });
};

const CLIENT_LIST_POPULATE = [
  { path: "assignedTo", select: "name email role profilePicture" },
  { path: "allocatedAccountant", select: "name email" },
  { path: "createdBy", select: "name role" },
] as const;

// ── Alphabetical order ───────────────────────────────────────────
// Client lists run A–Z by the name the app shows for a client: the company,
// or the contact's name when no company is recorded. The collation makes it
// case- and accent-insensitive and number-aware ("Client 2" before
// "Client 10"); _id breaks ties so paging never repeats or skips a row.
const NAME_COLLATION = {
  locale: "en",
  strength: 1,
  numericOrdering: true,
} as const;

const ADD_SORT_LABEL: PipelineStage = {
  $addFields: {
    _sortLabel: {
      $let: {
        vars: { company: { $trim: { input: { $ifNull: ["$company", ""] } } } },
        in: {
          $cond: [
            { $gt: [{ $strLenCP: "$$company" }, 0] },
            "$$company",
            { $trim: { input: { $ifNull: ["$name", ""] } } },
          ],
        },
      },
    },
  },
};
const SORT_BY_LABEL: PipelineStage = { $sort: { _sortLabel: 1, _id: 1 } };

/**
 * The ids of the clients matching `filter`, A–Z, from `skip` on (at most
 * `limit` of them when given). The order is computed in Mongo, so this hands
 * back ids only — load them with loadClientsInOrder.
 */
const sortedClientIds = async (
  filter: Record<string, unknown>,
  skip = 0,
  limit?: number,
): Promise<mongoose.Types.ObjectId[]> => {
  const rows = await ClientModel.aggregate<{ _id: mongoose.Types.ObjectId }>([
    { $match: filter },
    ADD_SORT_LABEL,
    SORT_BY_LABEL,
    ...(skip > 0 ? [{ $skip: skip }] : []),
    ...(limit ? [{ $limit: limit }] : []),
    { $project: { _id: 1 } },
  ]).collation(NAME_COLLATION);
  return rows.map((r) => r._id);
};

/** The listed clients (people populated) for `ids`, in the same order. */
const loadClientsInOrder = async (ids: mongoose.Types.ObjectId[]) => {
  if (ids.length === 0) return [];
  const docs = await ClientModel.find({ _id: { $in: ids } })
    .populate([...CLIENT_LIST_POPULATE])
    .lean();
  const byId = new Map(docs.map((c) => [String(c._id), c]));
  return ids.flatMap((id) => byId.get(String(id)) ?? []);
};

// GET /clients — A–Z by client name (see NAME_COLLATION)
//   ?assignee=<userId>     only that person's clients — the CEO may pick
//                          anyone, a supervisor themself or their team
//   ?assignee=unassigned   clients nobody is assigned to (CEO only)
//   ?accountantRole=primary|secondary
//                          with ?assignee=<userId>: that accountant's primary
//                          (or secondary) clients; without it, the caller's
export const getClients = async (req: AuthRequest, res: Response) => {
  try {
    const { page = "1", limit = "20", assignee } = req.query as Record<
      string,
      string
    >;
    const pageNo = Math.max(parseInt(page, 10) || 1, 1);
    const pageSize = Math.max(parseInt(limit, 10) || 20, 1);
    const uid = new mongoose.Types.ObjectId(req.user!.userId);

    const owners = await browsableOwnerIds(req);
    const picked = checkAssignee(assignee, owners);
    if ("error" in picked) {
      res
        .status(picked.error.status)
        .json({ success: false, message: picked.error.message });
      return;
    }

    let filter = buildClientListFilter(
      req.query as Record<string, string>,
      uid,
      owners,
      picked.id ?? uid,
    );
    if (picked.condition) filter = withCondition(filter, picked.condition);

    // ?serving=assigned — won / existing clients that are NOT waiting for an
    // accountant: exactly the other half of ?awaiting=all.
    if ((req.query as Record<string, string>).serving === "assigned") {
      filter = withCondition(filter, {
        $or: [{ isSalesLead: { $ne: true } }, { salesStage: "won" }],
      });
      filter = withCondition(filter, { $nor: [await awaitingBase()] });
    }

    // ?awaiting=all|none|<salesPersonId> — won clients still waiting for an
    // accountant (CEO only).
    const awaiting = (req.query as Record<string, string>).awaiting;
    if (awaiting) {
      if (owners) {
        res.status(403).json({ success: false, message: "Access denied" });
        return;
      }
      const cond = await awaitingCondition(awaiting);
      if ("error" in cond) {
        res.status(400).json({ success: false, message: cond.error });
        return;
      }
      filter = withCondition(filter, cond);
    }

    const [ids, total] = await Promise.all([
      sortedClientIds(filter, (pageNo - 1) * pageSize, pageSize),
      ClientModel.countDocuments(filter),
    ]);
    const clients = await loadClientsInOrder(ids);

    res.json({
      success: true,
      data: { clients },
      pagination: {
        page: pageNo,
        limit: pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// GET /clients/grouped — the caller's clients grouped by the person they are
// assigned to (CEO and supervisors only). Takes the same mine / salesOnly /
// salesStage / tab / search params as GET /clients.
//
//   ?perGroup=N   clients previewed per person, A–Z (default 5, max 20; 0 =
//                 counts only). Each group's `total` is always the full count
//                 — the client opens a person's whole list with
//                 ?assignee=<id>.
//
// A client assigned to several people is listed under each of them, so the
// group totals can add up to more than `totalClients` (the distinct count).
// A supervisor's groups are limited to themself and their active team, and
// every team member is listed — with total 0 if they have no clients — so a
// picker built from this stays stable. The CEO also gets an "unassigned"
// group (user: null) when there are such clients.
export const getClientsGrouped = async (req: AuthRequest, res: Response) => {
  try {
    if (!isCEO(req) && req.user!.role !== "supervisor") {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }
    const query = req.query as Record<string, string>;
    const uid = new mongoose.Types.ObjectId(req.user!.userId);
    const owners = await browsableOwnerIds(req);
    const filter = buildClientListFilter(query, uid, owners);
    const perGroup = Math.min(
      Math.max(parseInt(query.perGroup ?? "5", 10) || 0, 0),
      20,
    );

    // Whose groups may appear: with mine=true only the caller's own.
    // null = anyone (CEO).
    const scope = query.mine === "true" ? [uid] : owners;

    const [rows, unassignedTotal, totalClients] = await Promise.all([
      ClientModel.aggregate<{
        _id: mongoose.Types.ObjectId;
        total: number;
        ids?: mongoose.Types.ObjectId[];
      }>([
        { $match: filter },
        ADD_SORT_LABEL,
        SORT_BY_LABEL,
        { $unwind: "$assignedTo" },
        ...(scope ? [{ $match: { assignedTo: { $in: scope } } }] : []),
        {
          $group: {
            _id: "$assignedTo",
            total: { $sum: 1 },
            ...(perGroup > 0 ? { ids: { $push: "$_id" } } : {}),
          },
        },
        ...(perGroup > 0
          ? [
              {
                $project: { total: 1, ids: { $slice: ["$ids", perGroup] } },
              },
            ]
          : []),
      ]).collation(NAME_COLLATION),
      scope
        ? 0
        : ClientModel.countDocuments(withCondition(filter, UNASSIGNED_CONDITION)),
      ClientModel.countDocuments(filter),
    ]);

    const unassignedIds =
      !scope && perGroup > 0 && unassignedTotal > 0
        ? await sortedClientIds(
            withCondition(filter, UNASSIGNED_CONDITION),
            0,
            perGroup,
          )
        : [];

    // Who the groups belong to. A supervisor's whole active team is listed
    // even with no clients; anyone else only appears if they have some.
    const withClients = new Set(rows.map((r) => String(r._id)));
    const emptyTeamIds =
      scope && req.user!.role === "supervisor"
        ? scope.filter((id) => !withClients.has(String(id)))
        : [];
    const [people, clientDocs] = await Promise.all([
      User.find({
        $or: [
          { _id: { $in: rows.map((r) => r._id) } },
          { _id: { $in: emptyTeamIds }, isActive: true },
        ],
      })
        .select("name email role profilePicture department")
        .lean(),
      (() => {
        const ids = [...rows.flatMap((r) => r.ids ?? []), ...unassignedIds];
        return ids.length
          ? ClientModel.find({ _id: { $in: ids } })
              .populate([...CLIENT_LIST_POPULATE])
              .lean()
          : Promise.resolve([]);
      })(),
    ]);
    const personById = new Map(people.map((p) => [String(p._id), p]));
    const clientById = new Map(clientDocs.map((c) => [String(c._id), c]));
    const pick = (ids: mongoose.Types.ObjectId[] = []) =>
      ids.flatMap((id) => clientById.get(String(id)) ?? []);

    const personGroups = [
      ...rows.flatMap((r) => {
        const user = personById.get(String(r._id));
        return user
          ? [{ key: String(r._id), user, total: r.total, clients: pick(r.ids) }]
          : []; // assigned to a user who no longer exists
      }),
      ...emptyTeamIds.flatMap((id) => {
        const user = personById.get(String(id));
        return user ? [{ key: String(id), user, total: 0, clients: pick() }] : [];
      }),
    ].sort((a, b) => {
      // The caller first, then alphabetical.
      const mine = (g: { key: string }) => (g.key === String(uid) ? 0 : 1);
      return mine(a) - mine(b) || a.user.name.localeCompare(b.user.name);
    });

    const groups: {
      key: string;
      user: (typeof personGroups)[number]["user"] | null;
      total: number;
      clients: unknown[];
    }[] = [...personGroups];
    if (unassignedTotal > 0)
      groups.push({
        key: UNASSIGNED,
        user: null,
        total: unassignedTotal,
        clients: pick(unassignedIds),
      });

    res.json({ success: true, data: { groups, totalClients } });
    return;
  } catch (err) {
    console.error("getClientsGrouped error:", err);
    res.status(500).json({ success: false });
    return;
  }
};

// GET /clients/awaiting-by-sales — how many won clients each sales person
// still has waiting for an accountant (CEO only). Drives the "Unassigned"
// picker. Takes ?search= like the lists do. `noOwner` counts waiting clients
// with no sales person (existing clients the CEO added), so the numbers always
// add up to `total`.
export const getAwaitingBySales = async (req: AuthRequest, res: Response) => {
  try {
    if (!isCEO(req)) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }
    const uid = new mongoose.Types.ObjectId(req.user!.userId);
    const query = { tab: "won", search: (req.query.search as string) ?? "" };
    const filter = withCondition(
      buildClientListFilter(query, uid, null),
      await awaitingBase(),
    );
    const [clients, sales] = await Promise.all([
      ClientModel.find(filter).select("assignedTo createdBy").lean(),
      User.find({ role: "sales_person" })
        .select("name email role isActive")
        .sort({ name: 1 })
        .lean(),
    ]);
    const salesIds = new Set(sales.map((u) => String(u._id)));
    const counts = new Map<string, number>();
    let noOwner = 0;
    for (const c of clients) {
      const owners = [
        ...new Set((c.assignedTo ?? []).map(String).filter((id) => salesIds.has(id))),
      ];
      if (owners.length === 0 && c.createdBy && salesIds.has(String(c.createdBy)))
        owners.push(String(c.createdBy));
      if (owners.length === 0) noOwner++;
      owners.forEach((id) => counts.set(id, (counts.get(id) ?? 0) + 1));
    }
    res.json({
      success: true,
      data: {
        total: clients.length,
        noOwner,
        // Every active sales person is listed (0 if nothing is waiting);
        // a former one only while they still have clients waiting.
        groups: sales
          .filter((u) => u.isActive || counts.has(String(u._id)))
          .map((u) => ({ user: u, total: counts.get(String(u._id)) ?? 0 })),
      },
    });
    return;
  } catch (err) {
    console.error("getAwaitingBySales error:", err);
    res.status(500).json({ success: false });
    return;
  }
};

export const getClient = async (req: AuthRequest, res: Response) => {
  try {
    const ok = await canAccess(req.params.id, req.user!.userId, req.user!.role);
    if (!ok)
      return res.status(403).json({ success: false, message: "Access denied" });
    const client = await ClientModel.findById(req.params.id)
      .populate("assignedTo", "name email role profilePicture department")
      .populate("allocatedAccountant", "name email")
      .populate("createdBy", "name");
    if (!client) return res.status(404).json({ success: false });
    res.json({ success: true, data: { client } });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

export const updateClient = async (req: AuthRequest, res: Response) => {
  const allowed =
    isCEO(req) ||
    (isSalesPerson(req) &&
      (await canAccess(req.params.id, req.user!.userId, req.user!.role)));
  if (!allowed)
    return res.status(403).json({
      success: false,
      message: "Only CEO or the assigned sales person can update this client",
    });
  try {
    const { name, email, phone, company, industry, address, notes } = req.body;

    const before = await ClientModel.findById(req.params.id)
      .select(
        "name email emailLabel additionalEmails phone company industry address notes",
      )
      .lean();
    if (!before) return res.status(404).json({ success: false });

    if (email?.trim() && !isValidEmail(String(email).trim()))
      return res
        .status(400)
        .json({ success: false, message: "Enter a valid email address" });
    // Only touch the extra-address fields when the form actually sent them,
    // so older callers that don't know about them can't wipe them.
    const emailFields: Record<string, unknown> = {};
    if (req.body.emailLabel !== undefined)
      emailFields.emailLabel = String(req.body.emailLabel ?? "")
        .trim()
        .slice(0, 40);
    if (req.body.additionalEmails !== undefined) {
      const extra = normalizeAdditionalEmails(
        req.body.additionalEmails,
        email ?? before.email,
      );
      if (extra.error)
        return res.status(400).json({ success: false, message: extra.error });
      emailFields.additionalEmails = extra.value;
    }

    // Record when the profile note changed and who changed it.
    const notesChanged =
      notes !== undefined &&
      String(notes ?? "").trim() !== String(before.notes ?? "").trim();
    const notesStamp = notesChanged
      ? { notesUpdatedAt: new Date(), notesUpdatedBy: req.user!.userId }
      : {};

    const client = await ClientModel.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          name,
          email,
          ...emailFields,
          phone,
          company,
          industry,
          address,
          notes,
          ...notesStamp,
        },
      },
      { new: true, runValidators: true },
    ).populate("assignedTo", "name email role profilePicture");
    if (!client) return res.status(404).json({ success: false });
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const k of ["name", "email", "emailLabel", "phone", "company", "industry", "address", "notes"] as const) {
      const from = (before as any)?.[k] ?? "";
      const to = (client as any)[k] ?? "";
      if (String(from) !== String(to)) changes[k] = { from, to };
    }
    const addrList = (v: unknown) =>
      ((v as { label: string; email: string }[] | undefined) ?? [])
        .map((a) => `${a.label}: ${a.email}`)
        .join(", ");
    if (addrList(before.additionalEmails) !== addrList(client.additionalEmails))
      changes.additionalEmails = {
        from: addrList(before.additionalEmails),
        to: addrList(client.additionalEmails),
      };
    if (Object.keys(changes).length > 0)
      await logClientActivity(req, {
        clientId: client._id as mongoose.Types.ObjectId,
        clientName: client.name,
        category: "client",
        action: "client_updated",
        summary: `Updated client details: ${Object.keys(changes).join(", ")}`,
        details: { changes },
      });
    if (notesChanged)
      await notifyCeoOfSalesActivity(req, {
        clientId: String(client._id),
        type: "client_note",
        what: "updated a note",
        excerpt: String(notes ?? ""),
      });
    res.json({ success: true, data: { client } });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// PUT /clients/:id/email-addresses — edit the extra email addresses held for a
// client (and the label on the main one). Open to the CEO, the sales owner
// while the client is still a prospect, and the assigned accountants once it
// is won / existing — the accountant serving the client is the one who learns
// about a new contact (a manager, HR, finance…), which updateClient doesn't
// let them record. The main email itself is left alone.
export const updateClientEmailAddresses = async (
  req: AuthRequest,
  res: Response,
) => {
  try {
    const before = await ClientModel.findById(req.params.id)
      .select(
        "name email emailLabel additionalEmails assignedTo isSalesLead salesStage allocatedAccountant",
      )
      .lean();
    if (!before) return res.status(404).json({ success: false });

    // Who may change a client's email addresses:
    //   CEO                                   → always
    //   won / existing client                 → its assigned accountants
    //   prospect (not yet won)                → the sales person who owns it
    // Nobody else — not tech, supervisors, or a sales person once the client
    // is won (it is then served by accountants only).
    const userId = req.user!.userId;
    const role = req.user!.role;
    const isAssigned = (before.assignedTo ?? []).some(
      (id) => id.toString() === userId,
    );
    const prospect = !!before.isSalesLead && before.salesStage !== "won";
    const allowed =
      role === "ceo" ||
      (prospect
        ? role === "sales_person" && isAssigned
        : role === "accountant" &&
          (isAssigned || before.allocatedAccountant?.toString() === userId));
    if (!allowed)
      return res.status(403).json({
        success: false,
        message: prospect
          ? "Only the CEO or the sales person who owns this prospect can edit its email addresses"
          : "Only the CEO or the accountants assigned to this client can edit its email addresses",
      });

    const set: Record<string, unknown> = {};
    if (req.body.additionalEmails !== undefined) {
      const extra = normalizeAdditionalEmails(
        req.body.additionalEmails,
        before.email,
      );
      if (extra.error)
        return res.status(400).json({ success: false, message: extra.error });
      set.additionalEmails = extra.value;
    }
    if (req.body.emailLabel !== undefined)
      set.emailLabel = String(req.body.emailLabel ?? "")
        .trim()
        .slice(0, 40);
    if (Object.keys(set).length === 0)
      return res
        .status(400)
        .json({ success: false, message: "Nothing to update" });

    const client = await ClientModel.findByIdAndUpdate(
      req.params.id,
      { $set: set },
      { new: true, runValidators: true },
    ).populate("assignedTo", "name email role profilePicture");
    if (!client) return res.status(404).json({ success: false });

    const list = (v: unknown) =>
      ((v as { label: string; email: string }[] | undefined) ?? [])
        .map((a) => `${a.label}: ${a.email}`)
        .join(", ");
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (list(before.additionalEmails) !== list(client.additionalEmails))
      changes.additionalEmails = {
        from: list(before.additionalEmails),
        to: list(client.additionalEmails),
      };
    if ((before.emailLabel ?? "") !== (client.emailLabel ?? ""))
      changes.emailLabel = {
        from: before.emailLabel ?? "",
        to: client.emailLabel ?? "",
      };
    if (Object.keys(changes).length > 0)
      await logClientActivity(req, {
        clientId: client._id as mongoose.Types.ObjectId,
        clientName: client.name,
        category: "client",
        action: "client_updated",
        summary: `Updated client email addresses`,
        details: { changes },
      });
    res.json({ success: true, data: { client } });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// CEO may delete any client. A sales person may delete only the leads they
// created themselves, and only while they have not been won (once won, the
// CEO allocates an accountant and the client is no longer the BD's to remove).
export const deleteClient = async (req: AuthRequest, res: Response) => {
  if (!isCEO(req) && !isSalesPerson(req))
    return res.status(403).json({
      success: false,
      message: "You do not have permission to delete clients",
    });
  try {
    const client = await ClientModel.findById(req.params.id).select(
      "createdBy salesStage name",
    );
    if (!client)
      return res
        .status(404)
        .json({ success: false, message: "Client not found" });

    if (!isCEO(req)) {
      if (client.createdBy?.toString() !== req.user!.userId)
        return res.status(403).json({
          success: false,
          message: "You can only delete clients you added",
        });
      if (client.salesStage === "won")
        return res.status(403).json({
          success: false,
          message: "Won clients can no longer be deleted",
        });
    }

    await ClientModel.findByIdAndDelete(req.params.id);
    await ClientEmailModel.deleteMany({ clientId: req.params.id });
    await logClientActivity(req, {
      clientId: req.params.id,
      clientName: client.name,
      category: "client",
      action: "client_deleted",
      summary: `Deleted client "${client.name}"`,
    });
    res.json({ success: true });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// ═══════════════════════════════════════════════════════════════
// ASSIGNMENT  POST /clients/:id/assign  { userIds: string[] }
// ═══════════════════════════════════════════════════════════════

export const assignClient = async (req: AuthRequest, res: Response) => {
  if (!isCEO(req))
    return res
      .status(403)
      .json({ success: false, message: "Only CEO can assign clients" });
  try {
    const { userIds } = req.body as { userIds: string[] };
    if (!Array.isArray(userIds))
      return res
        .status(400)
        .json({ success: false, message: "userIds must be an array" });
    if (userIds.some((id) => !mongoose.Types.ObjectId.isValid(id)))
      return res
        .status(400)
        .json({ success: false, message: "userIds contains an invalid id" });

    const current = await ClientModel.findById(req.params.id).select(
      "assignedTo isSalesLead salesStage allocatedAccountant",
    );
    if (!current) return res.status(404).json({ success: false });

    // Who may be newly assigned depends on what the client is:
    //   prospect (still in the pipeline)  → sales people
    //   existing / won client             → accountants and accountant
    //                                       supervisors
    // and in both cases the CEO may assign THEMSELF. A won / existing client
    // is served by accountants only, so a sales person (e.g. the one who won
    // it) is taken off it when its team is saved.
    const prospect = current.isSalesLead && current.salesStage !== "won";
    const already = new Set(current.assignedTo.map((id) => id.toString()));
    const newIds = [...new Set(userIds.map(String))].filter(
      (id) => !already.has(id),
    );
    const found = await User.find({ _id: { $in: newIds } })
      .select("name email role isActive")
      .lean();
    const supervisorIds = prospect
      ? new Set<string>()
      : await getAccountantSupervisorIds();
    const invalid = newIds.some((id) => {
      const u = found.find((f) => String(f._id) === id);
      if (!u || !u.isActive) return true;
      if (id === req.user!.userId && u.role === "ceo") return false; // self
      return prospect
        ? u.role !== "sales_person"
        : !canServeClient(u.role, id, supervisorIds);
    });
    if (invalid)
      return res.status(400).json({
        success: false,
        message: prospect
          ? "A prospect can only be assigned to sales people (or yourself)"
          : "A client can only be assigned to accountants, accountant supervisors (or yourself)",
      });

    // Won / existing clients keep accountants only — drop anyone else.
    const finalIds = prospect ? userIds : await servingOnly(userIds, supervisorIds);

    // A won client keeps a PRIMARY accountant (`allocatedAccountant`) next to
    // its assignees. Setting the team here keeps that in step, so assigning
    // accountants to a won client the ordinary way also clears "Awaiting
    // accountant" and a removed primary is replaced by someone still serving.
    let primaryUpdate: { $set?: Record<string, unknown>; $unset?: Record<string, 1> } = {};
    if (!prospect) {
      const roles = finalIds.length
        ? await User.find({ _id: { $in: finalIds } })
            .select("role")
            .lean()
        : [];
      const serving = finalIds.filter((id) => {
        const u = roles.find((r) => String(r._id) === id);
        return (
          !!u &&
          (u.role === "accountant" || u.role === "ceo" || supervisorIds.has(id))
        );
      });
      const prev = current.allocatedAccountant?.toString();
      if (serving.length === 0) {
        if (prev) primaryUpdate = { $unset: { allocatedAccountant: 1, allocatedAt: 1, allocatedBy: 1 } };
      } else if (!prev || !serving.includes(prev)) {
        primaryUpdate = {
          $set: {
            allocatedAccountant: new mongoose.Types.ObjectId(serving[0]),
            allocatedAt: new Date(),
            allocatedBy: new mongoose.Types.ObjectId(req.user!.userId),
          },
        };
      }
    }

    const client = await ClientModel.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          assignedTo: finalIds.map((id) => new mongoose.Types.ObjectId(id)),
          assignedAt: new Date(),
          // Putting someone on the client answers the "accountant left" queue.
          ...(!prospect && finalIds.length > 0
            ? { needsReallocation: false }
            : {}),
          ...(primaryUpdate.$set ?? {}),
        },
        ...(primaryUpdate.$unset ? { $unset: primaryUpdate.$unset } : {}),
      },
      { new: true },
    ).populate("assignedTo", "name email role profilePicture");
    if (!client) return res.status(404).json({ success: false });

    {
      const names = (client.assignedTo as any[]).map((u) => u.name).filter(Boolean);
      await logClientActivity(req, {
        clientId: client._id as mongoose.Types.ObjectId,
        clientName: client.name,
        category: "assignment",
        action: "client_assigned",
        summary: names.length
          ? `Set assigned team to: ${names.join(", ")}`
          : "Removed all assigned team members",
        details: { assignedTo: names },
      });
    }

    // Tell the client's PRIMARY accountant — in the app, and by email when
    // newly put on the client — if they were just added or just became the
    // primary. Secondary accountants are never notified about a client.
    // (Done before responding so it isn't cut off on serverless.)
    if (!prospect) {
      const primaryId = client.allocatedAccountant?.toString();
      const prevPrimary = current.allocatedAccountant?.toString();
      const isNew = !!primaryId && newIds.includes(primaryId);
      if (
        primaryId &&
        primaryId !== req.user!.userId &&
        (isNew || primaryId !== prevPrimary)
      ) {
        try {
          await createNotification(
            primaryId,
            isNew
              ? `You have been allocated a new client: ${clientLabel(client)}`
              : `You are now the primary accountant for ${clientLabel(client)}`,
            "client_allocated",
            { clientId: String(client._id) },
          );
        } catch (err) {
          console.error("❌ client_allocated notify failed:", err);
        }
        const person = isNew
          ? found.find((f) => String(f._id) === primaryId)
          : undefined;
        if (person)
          await emailAssignee(person, req.user!.userId, [
            { id: String(client._id), name: clientLabel(client) },
          ]);
      }
    }

    res.json({ success: true, data: { client } });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// ═══════════════════════════════════════════════════════════════
// BULK ASSIGNMENT  POST /clients/bulk-assign  { clientIds, userIds }
// CEO picks several won / existing clients and puts the chosen accountants
// / accountant supervisors (or themself) on all of them at once.
//
// It only ADDS accountants: the accountants already on a client stay, because
// the selected clients each have a different set of assignees (use the
// per-client assign to remove one). A sales person still on a won / existing
// client is taken off, as these clients are served by accountants only.
//
// A won prospect that has no allocated accountant yet also gets the FIRST
// person in `userIds` as its allocated accountant, so it stops showing as
// "Awaiting accountant". One that already has one keeps it.
// ═══════════════════════════════════════════════════════════════

const BULK_ASSIGN_MAX_CLIENTS = 200;

/** Most accountants / supervisors one won client may be allocated to at once. */
const MAX_CLIENT_ACCOUNTANTS = 20;

export const bulkAssignClients = async (req: AuthRequest, res: Response) => {
  if (!isCEO(req))
    return res
      .status(403)
      .json({ success: false, message: "Only CEO can assign clients" });
  try {
    const { clientIds, userIds } = req.body as {
      clientIds?: unknown;
      userIds?: unknown;
    };
    if (!Array.isArray(clientIds) || clientIds.length === 0)
      return res
        .status(400)
        .json({ success: false, message: "Select at least one client" });
    if (!Array.isArray(userIds) || userIds.length === 0)
      return res.status(400).json({
        success: false,
        message: "Choose at least one person to assign",
      });
    const validId = (id: unknown): id is string =>
      typeof id === "string" && mongoose.Types.ObjectId.isValid(id);
    if (!clientIds.every(validId) || !userIds.every(validId))
      return res
        .status(400)
        .json({ success: false, message: "Contains an invalid id" });

    const uniqueClientIds = [...new Set(clientIds as string[])];
    const uniqueUserIds = [...new Set(userIds as string[])];
    if (uniqueClientIds.length > BULK_ASSIGN_MAX_CLIENTS)
      return res.status(400).json({
        success: false,
        message: `You can assign up to ${BULK_ASSIGN_MAX_CLIENTS} clients at a time`,
      });

    const [clients, people, supervisorIds] = await Promise.all([
      ClientModel.find({ _id: { $in: uniqueClientIds } }).select(
        "name company assignedTo isSalesLead salesStage allocatedAccountant needsReallocation",
      ),
      User.find({ _id: { $in: uniqueUserIds } })
        .select("name email role isActive")
        .lean(),
      getAccountantSupervisorIds(),
    ]);

    if (clients.length !== uniqueClientIds.length)
      return res.status(404).json({
        success: false,
        message: "Some of the selected clients no longer exist",
      });
    if (clients.some((c) => c.isSalesLead && c.salesStage !== "won"))
      return res.status(400).json({
        success: false,
        message:
          "Prospects can't be assigned here — select won or existing clients only",
      });

    const invalidPerson = uniqueUserIds.some((id) => {
      const u = people.find((p) => String(p._id) === id);
      if (!u || !u.isActive) return true;
      if (id === req.user!.userId && u.role === "ceo") return false; // self
      return !canServeClient(u.role, id, supervisorIds);
    });
    if (invalidPerson)
      return res.status(400).json({
        success: false,
        message:
          "Clients can only be assigned to accountants, accountant supervisors (or yourself)",
      });

    const toObjectId = (id: string) => new mongoose.Types.ObjectId(id);
    const now = new Date();
    const primaryId = uniqueUserIds[0];
    // Who on these clients may stay (accountants / supervisors / CEO).
    const everyoneOnClients = [
      ...new Set(clients.flatMap((c) => c.assignedTo.map((id) => id.toString()))),
    ];
    const staying = new Set(await servingOnly(everyoneOnClients, supervisorIds));
    const ops: mongoose.AnyBulkWriteOperation<any>[] = [];
    // Only each client's PRIMARY accountant is notified: when newly put on
    // the client, or when someone already on it becomes its primary.
    const newlyAssigned = new Map<string, { id: string; name: string }[]>();
    const newlyPrimary = new Map<string, { id: string; name: string }[]>();
    const bulkAudit: { id: mongoose.Types.ObjectId; name?: string; added: string[] }[] = [];
    let alreadyAssigned = 0;

    for (const c of clients) {
      const have = new Set(c.assignedTo.map((id) => id.toString()));
      const added = uniqueUserIds.filter((id) => !have.has(id));
      const keep = [...have].filter((id) => staying.has(id));
      const hasOthers = keep.length !== have.size; // e.g. a sales person
      // Won and existing clients each keep one primary accountant.
      const needsAllocation = !c.allocatedAccountant;
      if (
        added.length === 0 &&
        !hasOthers &&
        !needsAllocation &&
        !c.needsReallocation
      ) {
        alreadyAssigned += 1;
        continue;
      }

      const $set: Record<string, unknown> = {
        assignedTo: [...new Set([...keep, ...uniqueUserIds])].map(toObjectId),
      };
      if (added.length > 0) $set.assignedAt = now;
      if (c.needsReallocation) $set.needsReallocation = false;
      if (needsAllocation) {
        // An accountant already on the client becomes primary; otherwise the
        // first one chosen.
        $set.allocatedAccountant = toObjectId(keep[0] ?? primaryId);
        $set.allocatedAt = now;
        $set.allocatedBy = toObjectId(req.user!.userId);
      }
      bulkAudit.push({ id: c._id as mongoose.Types.ObjectId, name: (c as any).name, added });
      ops.push({
        updateOne: {
          filter: { _id: c._id },
          update: { $set },
        },
      });
      const clientPrimary = needsAllocation
        ? (keep[0] ?? primaryId)
        : String(c.allocatedAccountant);
      const entry = { id: String(c._id), name: clientLabel(c) };
      if (added.includes(clientPrimary))
        newlyAssigned.set(clientPrimary, [
          ...(newlyAssigned.get(clientPrimary) ?? []),
          entry,
        ]);
      else if (needsAllocation)
        newlyPrimary.set(clientPrimary, [
          ...(newlyPrimary.get(clientPrimary) ?? []),
          entry,
        ]);
    }

    if (ops.length > 0) await ClientModel.bulkWrite(ops);

    // One notification per person (not one per client), so assigning 40
    // clients to an accountant doesn't send 40 pings.
    for (const [userId, assigned] of newlyAssigned) {
      if (userId === req.user!.userId) continue;
      try {
        await createNotification(
          userId,
          assigned.length === 1
            ? `You have been allocated a new client: ${assigned[0].name}`
            : `You have been allocated ${assigned.length} new clients`,
          "client_allocated",
          assigned.length === 1 ? { clientId: assigned[0].id } : undefined,
        );
      } catch (err) {
        console.error("❌ client_allocated notify failed:", err);
      }
      // ...and one email per person, listing the clients they were given.
      const person = people.find((u) => String(u._id) === userId);
      if (person) await emailAssignee(person, req.user!.userId, assigned);
    }
    for (const [userId, promoted] of newlyPrimary) {
      if (userId === req.user!.userId) continue;
      try {
        await createNotification(
          userId,
          promoted.length === 1
            ? `You are now the primary accountant for ${promoted[0].name}`
            : `You are now the primary accountant for ${promoted.length} clients`,
          "client_allocated",
          promoted.length === 1 ? { clientId: promoted[0].id } : undefined,
        );
      } catch (err) {
        console.error("❌ client_allocated notify failed:", err);
      }
    }

    for (const a of bulkAudit) {
      const who = a.added
        .map((id) => people.find((u) => String(u._id) === id)?.name)
        .filter(Boolean);
      await logClientActivity(req, {
        clientId: a.id,
        clientName: a.name,
        category: "assignment",
        action: "client_bulk_assigned",
        summary: who.length
          ? `Assigned (bulk) to ${who.join(", ")}`
          : "Updated allocation (bulk assign)",
        details: { added: who },
      });
    }

    res.json({
      success: true,
      data: { updated: ops.length, alreadyAssigned },
    });
    return;
  } catch (err) {
    console.error("bulkAssignClients error:", err);
    res.status(500).json({ success: false });
    return;
  }
};

// ═══════════════════════════════════════════════════════════════
// WON CLIENTS → CEO ALLOCATES AN ACCOUNTANT
// ═══════════════════════════════════════════════════════════════

// GET /clients/awaiting-allocation — won leads that have no accountant yet,
// plus clients whose accountant has left the company (needsReallocation).
// CEO only. (A won client that already has an accountant among its
// assignees — e.g. assigned by hand before this flow existed — is not
// listed, so old data doesn't show up as pending.)
export const getAwaitingAllocation = async (
  req: AuthRequest,
  res: Response,
) => {
  if (!isCEO(req))
    return res
      .status(403)
      .json({ success: false, message: "Only the CEO can allocate accountants" });
  try {
    const clients = await ClientModel.find({
      $or: [
        // Won leads that were never given an accountant…
        {
          isSalesLead: true,
          salesStage: "won",
          allocatedAccountant: { $exists: false },
        },
        // …and clients whose accountant has left (deactivated / deleted).
        // Their whole history stays on the client for the next accountant.
        { needsReallocation: true },
      ],
    })
      .populate("assignedTo", "name email role")
      .populate("createdBy", "name")
      .sort({ wonAt: -1, updatedAt: -1 })
      .limit(100)
      .lean();

    const supervisorIds = await getAccountantSupervisorIds();
    const pending = clients.filter(
      (c: any) =>
        !(c.assignedTo ?? []).some(
          (u: any) =>
            u && canServeClient(u.role, String(u._id), supervisorIds),
        ),
    );
    res.json({ success: true, data: { clients: pending } });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// POST /clients/:id/allocate-accountant  { accountantIds: string[], primaryId? }
//   (the older single form  { accountantId }  still works)
// `primaryId` (one of accountantIds) is the PRIMARY accountant; the rest are
// SECONDARY. A client has exactly one primary and any number of secondaries.
// CEO only. Puts one or more accountants / accountant supervisors (or the CEO
// themself) on a won client — the same way existing clients are assigned.
//
// With `accountantIds` the list IS the client's serving team: people on it are
// added, people who served before but are not on it are taken off, and anyone
// who is not a server (the sales person who won the client) is taken off —
// won clients are served by accountants only. With the single `accountantId`
// the accountant is added and the previously allocated accountant is
// replaced, as before.
//
// `allocatedAccountant` stays as the PRIMARY accountant (the first one chosen,
// or the current primary if they are still on the team); the rest are ordinary
// assignees, so every existing access rule keeps working.
export const allocateAccountant = async (req: AuthRequest, res: Response) => {
  if (!isCEO(req))
    return res
      .status(403)
      .json({ success: false, message: "Only the CEO can allocate accountants" });
  try {
    const body = req.body as {
      accountantIds?: unknown;
      accountantId?: unknown;
      primaryId?: unknown;
    };
    const listMode = body.accountantIds !== undefined;
    const requested: unknown[] = listMode
      ? Array.isArray(body.accountantIds)
        ? body.accountantIds
        : []
      : body.accountantId
        ? [body.accountantId]
        : [];
    const validId = (id: unknown): id is string =>
      typeof id === "string" && mongoose.Types.ObjectId.isValid(id);
    if (requested.length === 0)
      return res.status(400).json({
        success: false,
        message: listMode
          ? "Choose at least one accountant"
          : "accountantId is required",
      });
    if (!requested.every(validId))
      return res
        .status(400)
        .json({ success: false, message: "Contains an invalid id" });
    const chosen = [...new Set(requested as string[])];
    // The CEO may name which of the chosen is the primary accountant; everyone
    // else chosen is a secondary accountant.
    const requestedPrimary =
      typeof body.primaryId === "string" && body.primaryId
        ? body.primaryId
        : undefined;
    if (requestedPrimary && !chosen.includes(requestedPrimary))
      return res.status(400).json({
        success: false,
        message: "The primary accountant must be one of the chosen accountants",
      });
    if (chosen.length > MAX_CLIENT_ACCOUNTANTS)
      return res.status(400).json({
        success: false,
        message: `A client can have up to ${MAX_CLIENT_ACCOUNTANTS} accountants`,
      });

    const [client, people, supervisorIds] = await Promise.all([
      ClientModel.findById(req.params.id),
      User.find({ _id: { $in: chosen } })
        .select("name email role isActive")
        .lean(),
      getAccountantSupervisorIds(),
    ]);
    if (!client)
      return res.status(404).json({ success: false, message: "Client not found" });
    // Won clients and existing clients (never in the pipeline) take
    // accountants; prospects still in the pipeline do not.
    if (
      client.isSalesLead &&
      client.salesStage !== "won" &&
      !client.needsReallocation
    )
      return res.status(400).json({
        success: false,
        message: "An accountant can only be allocated to a client that has been won",
      });

    // The CEO may keep a won client and serve it personally, so they are a
    // valid choice alongside the accountants.
    const invalid = chosen.some((id) => {
      const u = people.find((p) => String(p._id) === id);
      if (!u || !u.isActive) return true;
      if (id === req.user!.userId && u.role === "ceo") return false; // self
      return !canServeClient(u.role, id, supervisorIds);
    });
    if (invalid)
      return res.status(400).json({
        success: false,
        message: "Choose active accountants, accountant supervisors (or yourself)",
      });

    // Work out who on the client today is a "server" (as opposed to the sales
    // person who won it, who is taken off once accountants are allocated).
    const before = client.assignedTo.map((id) => id.toString());
    const beforeUsers = before.length
      ? await User.find({ _id: { $in: before } })
          .select("role")
          .lean()
      : [];
    const isServer = (id: string) => {
      const u = beforeUsers.find((b) => String(b._id) === id);
      return (
        !!u &&
        (u.role === "accountant" ||
          u.role === "ceo" ||
          supervisorIds.has(id))
      );
    };

    const previous = client.allocatedAccountant?.toString();
    const servingBefore = before.filter(isServer);
    // List mode: exactly the chosen team. Single mode: add them, and replace
    // the previously allocated accountant (anyone else serving stays).
    const team = listMode
      ? chosen
      : [...new Set([...servingBefore.filter((id) => id !== previous), ...chosen])];
    const primary =
      requestedPrimary ??
      (previous && team.includes(previous) ? previous : team[0]);

    // Only accountants / supervisors / the CEO stay on a won client — the
    // sales person who won it (or anyone else) is not kept.
    const assignees = [...new Set(team)];
    const added = team.filter((id) => !before.includes(id));
    const removed = servingBefore.filter((id) => !team.includes(id));
    const primaryChanged = primary !== previous;

    client.assignedTo = assignees.map((id) => new mongoose.Types.ObjectId(id));
    client.assignedAt = new Date();
    client.allocatedAccountant = new mongoose.Types.ObjectId(primary);
    if (primaryChanged || !client.allocatedAt) {
      client.allocatedAt = new Date();
      client.allocatedBy = new mongoose.Types.ObjectId(req.user!.userId);
    }
    // A client whose accountant left is back in service.
    client.needsReallocation = false;
    await client.save();

    const teamNames = team
      .map((id) => people.find((p) => String(p._id) === id)?.name)
      .filter(Boolean) as string[];

    // Tell the primary accountant (if newly added or newly primary) and the
    // sales person who won the client. Secondary accountants are never
    // notified about a client.
    try {
      for (const id of added) {
        if (id === req.user!.userId || id !== primary) continue;
        await createNotification(
          id,
          `You have been allocated a new client: ${clientLabel(client)} (as primary accountant)`,
          "client_allocated",
          { clientId: String(client._id) },
        );
        const person = people.find((p) => String(p._id) === id);
        if (person)
          await emailAssignee(person, req.user!.userId, [
            { id: String(client._id), name: clientLabel(client) },
          ]);
      }
      // Someone already on the client who has just become its primary is
      // told too.
      if (
        primaryChanged &&
        !added.includes(primary) &&
        primary !== req.user!.userId
      ) {
        await createNotification(
          primary,
          `You are now the primary accountant for ${clientLabel(client)}`,
          "client_allocated",
          { clientId: String(client._id) },
        );
      }
      const salesId = client.createdBy?.toString();
      if (
        (added.length > 0 || removed.length > 0) &&
        salesId &&
        salesId !== req.user!.userId &&
        !team.includes(salesId)
      ) {
        await createNotification(
          salesId,
          `${clientLabel(client)} has been allocated to ${teamNames.join(", ")}`,
          "client_allocated",
          { clientId: String(client._id) },
        );
      }
    } catch (err) {
      console.error("❌ client_allocated notify failed:", err);
    }

    const reallocated = servingBefore.length > 0 && (added.length > 0 || removed.length > 0);
    await logClientActivity(req, {
      clientId: client._id as mongoose.Types.ObjectId,
      clientName: client.name,
      category: "assignment",
      action: reallocated ? "accountant_reallocated" : "accountant_allocated",
      summary: `${reallocated ? "Reallocated" : "Allocated"} accountant${teamNames.length === 1 ? "" : "s"}: ${teamNames.join(", ")}${
        team.length > 1
          ? ` (primary: ${people.find((p) => String(p._id) === primary)?.name ?? "—"})`
          : ""
      }`,
      details: {
        accountantIds: team,
        primaryAccountantId: primary,
        previousAccountantId: previous,
        added,
        removed,
      },
    });
    const populated = await client.populate([
      { path: "assignedTo", select: "name email role profilePicture" },
      { path: "allocatedAccountant", select: "name email" },
    ]);
    res.json({ success: true, data: { client: populated } });
    return;
  } catch (err) {
    console.error("allocateAccountant error:", err);
    res.status(500).json({ success: false });
    return;
  }
};

// ═══════════════════════════════════════════════════════════════
// SALES PIPELINE — PATCH /clients/:id/stage  { stage, note? }
// Moves a client through: In discussion → Proposal Sent →
// Awaiting Client Decision → Agreement Sent → Won / Lost.
// Any note left with the change is kept as part of that stage's
// history entry (not just the client's general notes field).
// ═══════════════════════════════════════════════════════════════

export const updateClientStage = async (req: AuthRequest, res: Response) => {
  try {
    const ok = await canAccess(req.params.id, req.user!.userId, req.user!.role);
    if (!ok)
      return res.status(403).json({ success: false, message: "Access denied" });

    const { stage, note } = req.body as { stage: SalesStage; note?: string };
    if (!SALES_STAGES.includes(stage))
      return res.status(400).json({
        success: false,
        message: `Stage must be one of: ${SALES_STAGES.join(", ")}`,
      });

    const client = await ClientModel.findById(req.params.id);
    if (!client) return res.status(404).json({ success: false });

    // Existing clients (won before the pipeline existed) never enter it —
    // only prospects, added through the Sales workspace, have stages.
    if (!client.isSalesLead)
      return res.status(400).json({
        success: false,
        message: "Existing clients are not part of the sales pipeline",
      });

    const justWon = stage === "won" && client.salesStage !== "won";
    const prevStage = client.salesStage;
    client.salesStage = stage;
    if (justWon) {
      client.wonAt = new Date();
      // A won client is served by accountants only. If one is already on it,
      // the sales owner comes off straight away instead of lingering until the
      // next re-allocation.
      if (client.assignedTo.length > 0) {
        const team = await User.find({ _id: { $in: client.assignedTo } })
          .select("role")
          .lean();
        const salesIds = new Set(
          team.filter((u) => u.role === "sales_person").map((u) => String(u._id)),
        );
        const hasServer =
          !!client.allocatedAccountant ||
          team.some((u) => u.role === "accountant" || u.role === "supervisor");
        if (hasServer && salesIds.size > 0)
          client.assignedTo = client.assignedTo.filter(
            (id) => !salesIds.has(String(id)),
          );
      }
    }
    client.salesStageHistory.push({
      stage,
      note: note?.trim() || undefined,
      changedBy: new mongoose.Types.ObjectId(req.user!.userId),
      changedAt: new Date(),
    });

    await client.save();
    await logClientActivity(req, {
      clientId: client._id as mongoose.Types.ObjectId,
      clientName: client.name,
      category: "pipeline",
      action: "stage_changed",
      summary: `Sales stage: ${prevStage ?? "none"} → ${stage}${note?.trim() ? ` (note: ${note.trim().slice(0, 200)})` : ""}`,
      details: { from: prevStage, to: stage },
    });

    // A won lead moves to the CEO, who allocates an accountant to serve it.
    if (justWon && !client.allocatedAccountant) {
      try {
        const [ceos, actor] = await Promise.all([
          User.find({ role: "ceo", isActive: true }).select("_id").lean(),
          User.findById(req.user!.userId).select("name").lean(),
        ]);
        await Promise.all(
          ceos
            .filter((u) => String(u._id) !== req.user!.userId)
            .map((u) =>
              createNotification(
                String(u._id),
                `${clientLabel(client)} was won${actor?.name ? ` by ${actor.name}` : ""} — allocate an accountant to serve them`,
                "client_won",
                { clientId: String(client._id) },
              ),
            ),
        );
      } catch (err) {
        console.error("❌ client_won notify failed:", err);
      }
    }

    // Every other pipeline move by a sales person is surfaced to the CEO too.
    // (A fresh win with no accountant yet already sent its own, more specific
    // "allocate an accountant" notice above.)
    if (!(justWon && !client.allocatedAccountant))
      await notifyCeoOfSalesActivity(req, {
        clientId: String(client._id),
        type: "client_stage",
        what: `moved the sales stage to "${String(stage).replace(/_/g, " ")}"`,
        excerpt: note,
      });

    const populated = await client.populate([
      { path: "assignedTo", select: "name email role profilePicture" },
      { path: "allocatedAccountant", select: "name email" },
      { path: "createdBy", select: "name" },
      { path: "salesStageHistory.changedBy", select: "name role" },
    ]);

    res.json({ success: true, data: { client: populated } });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// ═══════════════════════════════════════════════════════════════
// EMAIL CHANNEL
// ═══════════════════════════════════════════════════════════════

// GET /clients/:id/emails  — paginated thread visible to CEO, supervisors, and assigned user
export const getClientEmails = async (req: AuthRequest, res: Response) => {
  try {
    const ok = await canAccess(req.params.id, req.user!.userId, req.user!.role);
    if (!ok)
      return res.status(403).json({ success: false, message: "Access denied" });

    const { page = "1", limit = "30" } = req.query as Record<string, string>;
    const skip = (Number(page) - 1) * Number(limit);

    const [emails, total] = await Promise.all([
      ClientEmailModel.find({ clientId: req.params.id })
        .populate("authorId", "name role email profilePicture")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      ClientEmailModel.countDocuments({ clientId: req.params.id }),
    ]);

    res.json({
      success: true,
      data: {
        // withAuthorFallback: a former team member's emails stay in the thread
        // (they belong to the client) and still show who wrote them.
        emails: emails.map((e) =>
          withAuthorFallback({
            ...e,
            // Swap cid: / Zoho-only image links for signed URLs on the way out.
            body: resolveCidImages(e.body, e.attachments as any),
            attachments: presentAttachments(e.attachments as any, e.body).map(
              (a, i) => ({ ...e.attachments[i], ...a, _id: e.attachments[i].fileKey }),
            ),
          }),
        ),
      },
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// POST /clients/:id/emails/sync — pull in any new mail from the mailboxes that
// can receive this client's replies (every assigned employee, plus whoever is
// looking at the page), so the thread is up to date without leaving the page
// or waiting for the scheduled sync. Throttled per client.
const lastClientEmailSync = new Map<string, number>();
const CLIENT_EMAIL_SYNC_COOLDOWN_MS = 20_000;

export const syncClientEmails = async (req: AuthRequest, res: Response) => {
  try {
    const ok = await canAccess(req.params.id, req.user!.userId, req.user!.role);
    if (!ok)
      return res.status(403).json({ success: false, message: "Access denied" });

    const client = await ClientModel.findById(req.params.id).select(
      "assignedTo",
    );
    if (!client) return res.status(404).json({ success: false });

    const userIds = [
      ...new Set([
        ...client.assignedTo.map((id) => id.toString()),
        req.user!.userId,
      ]),
    ];

    // Who has a connected mailbox, and who doesn't (their replies can't arrive).
    const [connected, people] = await Promise.all([
      EmailIntegrationModel.find({
        userId: { $in: userIds },
        status: { $ne: "disconnected" },
      }).select("userId"),
      User.find({ _id: { $in: userIds } }).select("name"),
    ]);
    const connectedIds = new Set(connected.map((c) => c.userId.toString()));
    const notConnected = people
      .filter((p) => !connectedIds.has(p._id.toString()))
      .map((p) => ({ _id: p._id.toString(), name: p.name }));

    const last = lastClientEmailSync.get(req.params.id) ?? 0;
    if (Date.now() - last < CLIENT_EMAIL_SYNC_COOLDOWN_MS) {
      return res.json({
        success: true,
        data: { throttled: true, synced: 0, notConnected },
      });
    }
    lastClientEmailSync.set(req.params.id, Date.now());

    const results = await Promise.allSettled(
      userIds.filter((u) => connectedIds.has(u)).map((u) => syncMyMailbox(u)),
    );
    let synced = 0;
    for (const r of results) {
      if (r.status === "fulfilled" && r.value) synced += r.value.messagesSynced;
      else if (r.status === "rejected")
        console.error("Client email sync failed for a mailbox:", r.reason);
    }

    if (synced > 0)
      await logClientActivity(req, {
        clientId: req.params.id,
        category: "email",
        action: "emails_synced",
        summary: `Synced mailbox — ${synced} new email${synced === 1 ? "" : "s"} pulled in`,
        details: { synced },
      });
    return res.json({ success: true, data: { synced, notConnected } });
  } catch (err) {
    return res.status(500).json({ success: false });
  }
};

// POST /clients/:id/emails/send  — send outbound email to client
// Body: { subject, body } + optional multipart file(s) under any field
// name (see middleware/upload.ts uploadToLocal.any()).
// Uses emailService to actually deliver it to the client's email address,
// with any uploaded files attached to the real outgoing SMTP message.
export const sendClientEmail = async (req: AuthRequest, res: Response) => {
  try {
    const ok = await canAccess(req.params.id, req.user!.userId, req.user!.role);
    if (!ok)
      return res.status(403).json({ success: false, message: "Access denied" });

    const client = await ClientModel.findById(req.params.id).select(
      "email emailLabel additionalEmails name company",
    );
    if (!client) return res.status(404).json({ success: false });
    const addresses = allClientAddresses(client);

    // ── Forward: the email being forwarded (same client only) ──────────
    const forwardOfId =
      typeof req.body?.forwardOf === "string" ? req.body.forwardOf.trim() : "";
    const isForward = forwardOfId !== "";
    if (isForward && !mongoose.Types.ObjectId.isValid(forwardOfId))
      return res
        .status(400)
        .json({ success: false, message: "Invalid email to forward" });
    const original = isForward
      ? await ClientEmailModel.findOne({
          _id: forwardOfId,
          clientId: req.params.id,
        })
      : null;
    if (isForward && !original)
      return res
        .status(404)
        .json({ success: false, message: "Email to forward not found" });

    if (addresses.length === 0 && !isForward)
      return res
        .status(400)
        .json({ success: false, message: "Client has no email address" });

    // ── To: all of the client's addresses, or only the ones picked ─────
    // Only addresses already saved on the client are accepted (never
    // free-typed ones), so this can't be used to mail arbitrary people.
    // `toEmails` omitted = the main address, which is what this endpoint
    // always did before a client could have several.
    const requestedTo = [
      ...new Set(parseIdList(req.body?.toEmails).map((e) => e.trim().toLowerCase())),
    ].filter(Boolean);
    const known = new Set(addresses.map((a) => a.email));
    if (requestedTo.some((e) => !known.has(e)))
      return res.status(400).json({
        success: false,
        message: "One or more recipients are not email addresses of this client",
      });

    // Forward only: company team members can be on the To line as well. Like
    // Cc, they are chosen by id (never free-typed), so this still can't be
    // used to mail arbitrary outside addresses.
    const toUserRequested = isForward
      ? [...new Set(parseIdList(req.body?.toUserIds))].filter(
          (id) => id !== req.user!.userId,
        )
      : [];
    if (toUserRequested.some((id) => !mongoose.Types.ObjectId.isValid(id)))
      return res
        .status(400)
        .json({ success: false, message: "Invalid team member" });
    if (toUserRequested.length > MAX_CLIENT_EMAIL_CC)
      return res.status(400).json({
        success: false,
        message: `You can forward to at most ${MAX_CLIENT_EMAIL_CC} team members`,
      });
    const toUsers = toUserRequested.length
      ? await User.find({
          _id: { $in: toUserRequested },
          isActive: true,
          email: { $exists: true, $ne: "" },
        })
          .select("name email")
          .lean()
      : [];
    if (toUsers.length !== toUserRequested.length)
      return res.status(400).json({
        success: false,
        message:
          "One or more team members are no longer active or have no email address",
      });
    const staffToEmails = toUsers.map((u) => String(u.email).toLowerCase());

    // A forward never falls back to the client's main address: if the user
    // only picked team members, the client must not be mailed.
    const clientRecipients =
      requestedTo.length || isForward
        ? requestedTo
        : [(addresses.find((a) => a.primary) ?? addresses[0]).email];
    const recipients = [
      ...clientRecipients,
      ...staffToEmails.filter((e) => !clientRecipients.includes(e)),
    ];
    if (recipients.length === 0)
      return res
        .status(400)
        .json({ success: false, message: "Choose at least one recipient" });
    const toLine = recipients.join(", ");

    // Cc'd client addresses: same rule as To, and never listed twice.
    const requestedClientCc = [
      ...new Set(parseIdList(req.body?.ccEmails).map((e) => e.trim().toLowerCase())),
    ].filter(Boolean);
    if (requestedClientCc.some((e) => !known.has(e)))
      return res.status(400).json({
        success: false,
        message: "One or more Cc addresses are not email addresses of this client",
      });
    const clientCc = requestedClientCc.filter((e) => !recipients.includes(e));

    const { subject, body } = req.body as { subject: string; body: string };
    if (!subject?.trim())
      return res
        .status(400)
        .json({ success: false, message: "Subject is required" });
    if (!body?.trim())
      return res
        .status(400)
        .json({ success: false, message: "Body is required" });

    // ── Cc: company team members ──────────────────────────────────
    // Staff only (by id, never free-typed addresses): the client's email is
    // the company's correspondence, and a Cc'd colleague gets a real copy in
    // their own inbox. Anyone active with an address can be copied.
    const ccRequested = [...new Set(parseIdList(req.body?.ccIds))].filter(
      (id) => id !== req.user!.userId,
    );
    if (ccRequested.some((id) => !mongoose.Types.ObjectId.isValid(id)))
      return res
        .status(400)
        .json({ success: false, message: "Invalid Cc recipient" });
    if (ccRequested.length > MAX_CLIENT_EMAIL_CC)
      return res.status(400).json({
        success: false,
        message: `You can Cc at most ${MAX_CLIENT_EMAIL_CC} people`,
      });
    const ccUsers = ccRequested.length
      ? await User.find({
          _id: { $in: ccRequested },
          isActive: true,
          email: { $exists: true, $ne: "" },
        })
          .select("name email")
          .lean()
      : [];
    if (ccUsers.length !== ccRequested.length)
      return res.status(400).json({
        success: false,
        message:
          "One or more people you tried to Cc are no longer active or have no email address",
      });
    const cc: IClientEmailCc[] = [
      ...clientCc.map((email) => ({ name: email, email })),
      ...ccUsers
        .map((u) => ({
          userId: u._id as mongoose.Types.ObjectId,
          name: u.name,
          email: String(u.email).toLowerCase(),
        }))
        .filter((u) => !recipients.includes(u.email) && !clientCc.includes(u.email)),
    ];

    const uploadedFiles =
      (req.files as Express.Multer.File[] | undefined) ?? [];
    // Forward: carry the original's files. Each one is copied inside S3 so this
    // email owns its copy (deleting the original can't break the forward).
    // `forwardAttachmentKeys` = the files the sender kept; omitted = all.
    let carried: IClientEmailAttachment[] = [];
    if (original) {
      const wanted =
        req.body?.forwardAttachmentKeys === undefined
          ? null
          : new Set(parseIdList(req.body.forwardAttachmentKeys));
      const source = (original.attachments ?? []).filter(
        (a) => !wanted || wanted.has(a.fileKey),
      );
      const copies = await Promise.all(
        source.map(async (a) => ({ a, key: await copyObjectInS3(a.fileKey) })),
      );
      const failed = copies.find((c) => !c.key);
      if (failed)
        return res.status(502).json({
          success: false,
          message: `Couldn't copy the attachment "${failed.a.filename}". Nothing was sent.`,
        });
      carried = copies.map(({ a, key }) => ({
        filename: a.filename,
        fileKey: key as string,
        size: a.size,
        mimeType: a.mimeType,
      }));
    }
    const attachments: IClientEmailAttachment[] = [
      ...carried,
      ...uploadedFiles.map((f) => ({
        filename: f.originalname,
        fileKey: f.filename,
        size: f.size,
        mimeType: f.mimetype,
      })),
    ];

    // Store in DB first (so it shows immediately even if email delivery lags)
    const record = await ClientEmailModel.create({
      clientId: req.params.id,
      authorId: req.user!.userId,
      direction: "outbound",
      subject: subject.trim(),
      body: body.trim(),
      toEmail: toLine,
      cc: cc.length ? cc : undefined,
      attachments,
      status: "sent",
      sentAt: new Date(),
    });

    // Actually send via emailService (non-blocking — fire and forget with error catch)
    const sender = await User.findById(req.user!.userId).select("name email");
    try {
      await sendDirectUserEmail({
        // nodemailer takes a comma-separated list; everyone is on one To line,
        // so the client's people can reply-all to each other.
        toEmail: toLine,
        ccEmails: cc.length ? cc.map((c) => c.email) : undefined,
        subject: subject.trim(),
        body: body.trim(),
        fromName: sender?.name ?? "Account Manager",
        fromEmail: sender?.email,
        attachments: [
          ...(await loadMailAttachments(carried as any)),
          ...uploadedFiles.map((f) => ({
            filename: f.originalname,
            // memoryStorage (Vercel) has no f.path — send the buffer
            content: f.buffer,
            contentType: f.mimetype,
          })),
        ],
      });
    } catch (mailErr) {
      console.error("Client email delivery failed (record saved):", mailErr);
      reportDeliveryFailure({
        channel: "email",
        route: "POST /clients/:id/emails/send",
        error: mailErr,
        requestId: res.locals["requestId"],
        user: { id: req.user!.userId, role: req.user!.role },
      });
      // Reflect the real delivery outcome so the supervisor/CEO viewing
      // this thread aren't shown "sent" for an email the client never got.
      record.status = "failed";
      await record.save();
    }

    await logClientActivity(req, {
      clientId: req.params.id,
      clientName: client.name,
      category: "email",
      action: record.status === "failed" ? "email_failed" : "email_sent",
      summary: `${record.status === "failed" ? "Failed to " + (isForward ? "forward" : "send") : isForward ? "Forwarded" : "Sent"} email "${record.subject}" to ${toLine}`,
      details: { subject: record.subject, to: recipients, cc: cc.map((c) => c.email), attachments: attachments.length, ...(isForward ? { forwardOf: forwardOfId } : {}) },
    });
    const populated = await record.populate(
      "authorId",
      "name role email profilePicture",
    );
    const emailObj = populated.toObject();
    res.status(201).json({
      success: true,
      data: {
        email: {
          ...emailObj,
          attachments: withSignedAttachmentUrls(emailObj.attachments),
        },
      },
    });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// POST /clients/:id/emails/:emailId/resend — re-attempt delivery of an
// outbound email whose SMTP send failed. Re-uses the stored record (same
// subject, body, recipients, Cc and S3 attachments) instead of creating a
// duplicate, and flips it to "sent" only once the mail server accepts it.
export const resendClientEmail = async (req: AuthRequest, res: Response) => {
  try {
    const ok = await canAccess(req.params.id, req.user!.userId, req.user!.role);
    if (!ok)
      return res.status(403).json({ success: false, message: "Access denied" });

    const record = await ClientEmailModel.findOne({
      _id: req.params.emailId,
      clientId: req.params.id,
    });
    if (!record)
      return res.status(404).json({ success: false, message: "Email not found" });

    // Same rule as delete: the author or the CEO. Stops anyone who can merely
    // see the client from re-firing a colleague's email.
    const isAuthor = record.authorId.toString() === req.user!.userId;
    if (!isAuthor && !isCEO(req))
      return res.status(403).json({
        success: false,
        message: "You can only resend your own emails",
      });

    if (
      record.direction !== "outbound" ||
      record.source !== "system" ||
      record.status !== "failed"
    )
      return res.status(409).json({
        success: false,
        message: "Only a failed outbound email can be resent",
      });

    const toLine = (record.toEmail ?? "").trim();
    if (!toLine)
      return res
        .status(400)
        .json({ success: false, message: "This email has no recipient on record" });

    const sender = await User.findById(record.authorId).select("name email");
    const client = await ClientModel.findById(req.params.id).select("name");

    let failureReason: string | null = null;
    try {
      await sendDirectUserEmail({
        toEmail: toLine,
        ccEmails: record.cc?.length ? record.cc.map((c) => c.email) : undefined,
        subject: record.subject,
        body: record.body,
        fromName: sender?.name ?? "Account Manager",
        fromEmail: sender?.email,
        attachments: await loadMailAttachments(record.attachments as any),
      });
    } catch (mailErr: any) {
      console.error("Client email resend failed:", mailErr);
      reportDeliveryFailure({
        channel: "email",
        route: "POST /clients/:id/emails/:id/resend",
        error: mailErr,
        requestId: res.locals["requestId"],
        user: { id: req.user!.userId, role: req.user!.role },
      });
      failureReason = mailErr?.message || "Unknown email error";
    }

    if (!failureReason) {
      record.status = "sent";
      record.sentAt = new Date();
      await record.save();
    }

    await logClientActivity(req, {
      clientId: req.params.id,
      clientName: client?.name,
      category: "email",
      action: failureReason ? "email_failed" : "email_resent",
      summary: `${failureReason ? "Failed to resend" : "Resent"} email "${record.subject}" to ${toLine}`,
      details: { subject: record.subject, to: toLine.split(",").map((e) => e.trim()) },
    });

    const populated = await record.populate(
      "authorId",
      "name role email profilePicture",
    );
    const emailObj = populated.toObject();
    return res.status(failureReason ? 502 : 200).json({
      success: !failureReason,
      message: failureReason
        ? `Resend failed: ${failureReason}`
        : "Email resent successfully",
      data: {
        email: {
          ...emailObj,
          attachments: withSignedAttachmentUrls(emailObj.attachments),
        },
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: "Failed to resend email" });
  }
};

// Manual inbound-logging was removed — received emails are now captured
// exclusively through Zoho sync (see services/emailSyncService.ts). This
// keeps ClientEmail records with direction "inbound" trustworthy as
// actually-received mail, rather than a mix of real and self-reported ones.

// DELETE /clients/:id/emails/:emailId
export const deleteClientEmail = async (req: AuthRequest, res: Response) => {
  try {
    const record = await ClientEmailModel.findById(req.params.emailId);
    if (!record) return res.status(404).json({ success: false });
    const isAuthor = record.authorId.toString() === req.user!.userId;
    if (!isAuthor && !isCEO(req))
      return res.status(403).json({ success: false });
    await record.deleteOne();
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "email",
      action: "email_deleted",
      summary: `Deleted ${record.direction} email "${record.subject}"`,
      details: { subject: record.subject, direction: record.direction },
    });
    res.json({ success: true });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// ═══════════════════════════════════════════════════════════════
// LINKED WORKING DOCUMENTS
// CEO sees all working docs from every assigned employee.
// Supervisor sees docs from their subordinates assigned to this client.
// User sees only their own.
// ═══════════════════════════════════════════════════════════════

export const getClientDocuments = async (req: AuthRequest, res: Response) => {
  try {
    const ok = await canAccess(req.params.id, req.user!.userId, req.user!.role);
    if (!ok)
      return res.status(403).json({ success: false, message: "Access denied" });

    const {
      page = "1",
      limit = "20",
      // "all" (default) = every document of the client, "root" = only those
      // not in a folder, or a client-folder id = only that folder's documents.
      folderId = "all",
    } = req.query as Record<string, string>;
    const skip = (Number(page) - 1) * Number(limit);

    // Documents uploaded against this client (POST /documents with
    // clientId). Everyone with access to the client sees the same list.
    const filter: Record<string, any> = {
      clientId: new mongoose.Types.ObjectId(req.params.id),
      isDeleted: { $ne: true },
    };
    if (folderId === "root") {
      filter.clientFolderId = null; // matches unset as well
    } else if (folderId !== "all") {
      if (!mongoose.Types.ObjectId.isValid(folderId)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid folder" });
      }
      filter.clientFolderId = new mongoose.Types.ObjectId(folderId);
    }
    const [documents, total] = await Promise.all([
      DocumentModel.find(filter)
        .populate("ownerId", "name email role")
        .select(
          "title fileType fileName fileSize documentType createdAt description folderId clientFolderId ownerId",
        )
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      DocumentModel.countDocuments(filter),
    ]);

    res.json({
      success: true,
      data: { documents },
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};

// GET /clients/employees  — list of assignable employees (CEO only)
export const getAssignableEmployees = async (
  req: AuthRequest,
  res: Response,
) => {
  if (!isCEO(req)) return res.status(403).json({ success: false });
  try {
    const [people, supervisorIds] = await Promise.all([
      User.find({
        role: { $in: ["supervisor", "sales_person", "accountant"] },
        isActive: true,
      })
        .select("_id name email role profilePicture department")
        .sort({ name: 1 })
        .lean(),
      getAccountantSupervisorIds(),
    ]);
    // Sales people (for prospects) and accountants are listed as they are.
    // Supervisors are listed ONLY when they supervise accountants — those
    // are the only supervisors a client can be assigned to — and are marked
    // so the UI can offer them next to the accountants.
    const employees = people
      .filter((p) => p.role !== "supervisor" || supervisorIds.has(String(p._id)))
      .map((p) =>
        p.role === "supervisor" ? { ...p, accountantSupervisor: true } : p,
      );
    res.json({ success: true, data: { employees } });
    return;
  } catch (err) {
    res.status(500).json({ success: false });
    return;
  }
};