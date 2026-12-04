import { Response } from "express";
import { logClientActivity } from "../utils/clientAudit";
import mongoose from "mongoose";
import { AuthRequest } from "../types/auth";
import { ClientModel } from "../models/Client";
import { ClientExtraFieldModel } from "../models/ClientExtraField";
import { encryptToken, decryptToken } from "../utils/tokenCrypto";
import { getAccountantSupervisorIds } from "../utils/accountantSupervisors";
import { User } from "../models/User";
import { isTechDepartmentName } from "../middleware/auth";

// ═══════════════════════════════════════════════════════════════
// CLIENT EXTRA INFO — custom label/value pairs (iTax / eTIMS logins, …)
//
// Only for WON or EXISTING clients (never a live prospect), and only for:
//   - the CEO,
//   - a Tech department supervisor (NOT every tech user),
//   - the accountant(s) assigned to the client,
//   - the sales person who won the client.
// The same rule governs reading and writing.
// ═══════════════════════════════════════════════════════════════

const MASK = "••••••••";

type Access =
  | { ok: true }
  | { ok: false; status: number; message: string };

const checkAccess = async (req: AuthRequest): Promise<Access> => {
  const { userId, role } = req.user!;
  if (!mongoose.Types.ObjectId.isValid(req.params.id))
    return { ok: false, status: 404, message: "Client not found" };

  const client = await ClientModel.findById(req.params.id).select(
    "assignedTo createdBy isSalesLead salesStage",
  );
  if (!client) return { ok: false, status: 404, message: "Client not found" };

  // Prospects still in the pipeline have nothing to store yet.
  const wonOrExisting = !client.isSalesLead || client.salesStage === "won";
  if (!wonOrExisting)
    return {
      ok: false,
      status: 400,
      message: "Extra info is only available for won or existing clients",
    };

  const deny: Access = {
    ok: false,
    status: 403,
    message:
      "Only the CEO, the assigned accountant(s) or the sales person who won this client can access this information",
  };

  if (role === "ceo") return { ok: true };

  // Tech access is limited to Tech-department supervisors; ordinary tech
  // users get nothing here.
  if (role === "supervisor") {
    const me = await User.findById(userId).select("department");
    if (isTechDepartmentName(me?.department)) return { ok: true };
  }

  const isAssigned = client.assignedTo.some((id) => id.toString() === userId);

  if (role === "accountant" && isAssigned) return { ok: true };
  if (role === "supervisor" && isAssigned) {
    // Only supervisors who actually work as accountants count.
    const supervisorIds = await getAccountantSupervisorIds();
    if (supervisorIds.has(userId)) return { ok: true };
  }
  // The sales person who won the client (they created the lead).
  if (
    role === "sales_person" &&
    client.isSalesLead &&
    client.createdBy?.toString() === userId
  )
    return { ok: true };

  return deny;
};

const MAX_GROUP_FIELDS = 30;

const serialize = (f: any) => ({
  _id: String(f._id),
  group: f.group || undefined,
  label: f.label,
  value: f.isSecret ? MASK : f.value,
  isSecret: f.isSecret,
  createdBy: f.createdBy,
  updatedBy: f.updatedBy,
  createdAt: f.createdAt,
  updatedAt: f.updatedAt,
});

const cleanInput = (body: any) => {
  const label = typeof body?.label === "string" ? body.label.trim() : "";
  const value = typeof body?.value === "string" ? body.value : "";
  return { label, value, isSecret: body?.isSecret === true };
};

// GET /clients/:id/extra-info
export const getClientExtraInfo = async (req: AuthRequest, res: Response) => {
  try {
    const access = await checkAccess(req);
    if (!access.ok)
      return res
        .status(access.status)
        .json({ success: false, message: access.message });

    const fields = await ClientExtraFieldModel.find({ clientId: req.params.id })
      .sort({ createdAt: 1 })
      .populate("createdBy", "name")
      .populate("updatedBy", "name")
      .lean();
    return res.json({
      success: true,
      data: { fields: fields.map(serialize) },
    });
  } catch {
    return res.status(500).json({ success: false });
  }
};

// POST /clients/:id/extra-info  { label, value, isSecret? }
export const createClientExtraField = async (
  req: AuthRequest,
  res: Response,
) => {
  try {
    const access = await checkAccess(req);
    if (!access.ok)
      return res
        .status(access.status)
        .json({ success: false, message: access.message });

    const { label, value, isSecret } = cleanInput(req.body);
    if (!label || label.length > 100)
      return res.status(400).json({
        success: false,
        message: "Field name is required (max 100 characters)",
      });
    if (!value.trim() || value.length > 4000)
      return res.status(400).json({
        success: false,
        message: "Value is required (max 4000 characters)",
      });

    const group =
      typeof req.body?.group === "string" ? req.body.group.trim() : "";
    if (group.length > 100)
      return res.status(400).json({
        success: false,
        message: "Group name is too long (max 100 characters)",
      });

    const created = await ClientExtraFieldModel.create({
      clientId: req.params.id,
      group: group || undefined,
      label,
      value: isSecret ? encryptToken(value) : value,
      isSecret,
      createdBy: req.user!.userId,
    });
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "logins",
      action: "login_added",
      summary: `Added login detail "${created.group ? `${created.group} – ` : ""}${created.label}"${created.isSecret ? " (secret)" : ""}`,
      details: { label: created.label, group: created.group },
    });
    return res.status(201).json({
      success: true,
      data: { field: serialize(created.toObject()) },
    });
  } catch {
    return res.status(500).json({ success: false });
  }
};

// PUT /clients/:id/extra-info/:fieldId  { label?, value?, isSecret? }
// Omit `value` to keep the stored value (e.g. just rename a secret field
// without having to reveal and re-type it).
export const updateClientExtraField = async (
  req: AuthRequest,
  res: Response,
) => {
  try {
    const access = await checkAccess(req);
    if (!access.ok)
      return res
        .status(access.status)
        .json({ success: false, message: access.message });
    if (!mongoose.Types.ObjectId.isValid(req.params.fieldId))
      return res.status(404).json({ success: false });

    const field = await ClientExtraFieldModel.findOne({
      _id: req.params.fieldId,
      clientId: req.params.id,
    });
    if (!field) return res.status(404).json({ success: false });

    const { label, value } = cleanInput(req.body);
    const oldLabel = field.label;
    const nextSecret =
      typeof req.body?.isSecret === "boolean"
        ? req.body.isSecret
        : field.isSecret;

    if (req.body?.label !== undefined) {
      if (!label || label.length > 100)
        return res.status(400).json({
          success: false,
          message: "Field name is required (max 100 characters)",
        });
      field.label = label;
    }

    if (req.body?.value !== undefined && value !== "") {
      if (value.length > 4000)
        return res
          .status(400)
          .json({ success: false, message: "Value is too long" });
      field.value = nextSecret ? encryptToken(value) : value;
    } else if (nextSecret !== field.isSecret) {
      // Toggling secrecy without a new value: re-store the existing one.
      const plain = field.isSecret ? decryptToken(field.value) : field.value;
      field.value = nextSecret ? encryptToken(plain) : plain;
    }
    field.isSecret = nextSecret;
    field.updatedBy = new mongoose.Types.ObjectId(req.user!.userId);
    await field.save();

    await logClientActivity(req, {
      clientId: req.params.id,
      category: "logins",
      action: "login_updated",
      summary:
        oldLabel !== field.label
          ? `Renamed login detail "${oldLabel}" → "${field.label}"`
          : `Updated login detail "${field.label}"${req.body?.value !== undefined && value !== "" ? " (value changed)" : ""}`,
      details: { label: field.label },
    });

    return res.json({
      success: true,
      data: { field: serialize(field.toObject()) },
    });
  } catch {
    return res.status(500).json({ success: false });
  }
};

// DELETE /clients/:id/extra-info/:fieldId
export const deleteClientExtraField = async (
  req: AuthRequest,
  res: Response,
) => {
  try {
    const access = await checkAccess(req);
    if (!access.ok)
      return res
        .status(access.status)
        .json({ success: false, message: access.message });
    if (!mongoose.Types.ObjectId.isValid(req.params.fieldId))
      return res.status(404).json({ success: false });

    const removed = await ClientExtraFieldModel.findOneAndDelete({
      _id: req.params.fieldId,
      clientId: req.params.id,
    });
    if (!removed) return res.status(404).json({ success: false });
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "logins",
      action: "login_deleted",
      summary: `Removed login detail "${removed.label}"`,
      details: { label: removed.label },
    });
    return res.json({ success: true });
  } catch {
    return res.status(500).json({ success: false });
  }
};

// GET /clients/:id/extra-info/:fieldId/reveal → { value }
// The only place a secret is ever decrypted. Never cached.
export const revealClientExtraField = async (
  req: AuthRequest,
  res: Response,
) => {
  try {
    const access = await checkAccess(req);
    if (!access.ok)
      return res
        .status(access.status)
        .json({ success: false, message: access.message });
    if (!mongoose.Types.ObjectId.isValid(req.params.fieldId))
      return res.status(404).json({ success: false });

    const field = await ClientExtraFieldModel.findOne({
      _id: req.params.fieldId,
      clientId: req.params.id,
    });
    if (!field) return res.status(404).json({ success: false });

    res.setHeader("Cache-Control", "no-store");
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "logins",
      action: "login_revealed",
      summary: `Viewed/copied login detail "${field.label}"`,
      details: { label: field.label },
    });
    return res.json({
      success: true,
      data: {
        value: field.isSecret ? decryptToken(field.value) : field.value,
      },
    });
  } catch {
    return res.status(500).json({ success: false });
  }
};

// POST /clients/:id/extra-info/group
//   { group: "KRA iTax – Branch 2",
//     fields: [{ label: "Username", value: "…", isSecret?: false },
//              { label: "Password", value: "…", isSecret: true }, …] }
// Creates a whole section — a name plus as many label/value rows as needed —
// in one go. All rows are validated first, so it is all-or-nothing.
export const createClientExtraGroup = async (
  req: AuthRequest,
  res: Response,
) => {
  try {
    const access = await checkAccess(req);
    if (!access.ok)
      return res
        .status(access.status)
        .json({ success: false, message: access.message });

    let group =
      typeof req.body?.group === "string" ? req.body.group.trim() : "";
    if (group.length > 100)
      return res.status(400).json({
        success: false,
        message: "Section name is too long (max 100 characters)",
      });
    // No name given (e.g. just a username + password): call it "Login N",
    // numbering after the highest one this client already has.
    if (!group) {
      const existing = await ClientExtraFieldModel.distinct("group", {
        clientId: req.params.id,
        group: /^Login \d+$/,
      });
      const highest = existing.reduce(
        (max: number, g: string) => Math.max(max, Number(g.slice(6)) || 0),
        0,
      );
      group = `Login ${highest + 1}`;
    }

    const rawFields: unknown[] = Array.isArray(req.body?.fields)
      ? req.body.fields
      : [];
    // Blank rows are simply skipped, so an unused "Password" row isn't an error.
    const rows = rawFields
      .map(cleanInput)
      .filter((r) => r.label || r.value.trim());
    if (rows.length === 0)
      return res.status(400).json({
        success: false,
        message: "Add at least one field with a name and a value",
      });
    if (rows.length > MAX_GROUP_FIELDS)
      return res.status(400).json({
        success: false,
        message: `A section can have at most ${MAX_GROUP_FIELDS} fields`,
      });
    for (const r of rows) {
      if (!r.label || r.label.length > 100)
        return res.status(400).json({
          success: false,
          message: "Every field needs a name (max 100 characters)",
        });
      if (!r.value.trim() || r.value.length > 4000)
        return res.status(400).json({
          success: false,
          message: `"${r.label}" needs a value (max 4000 characters)`,
        });
    }

    const created = await ClientExtraFieldModel.insertMany(
      rows.map((r) => ({
        clientId: req.params.id,
        group,
        label: r.label,
        value: r.isSecret ? encryptToken(r.value) : r.value,
        isSecret: r.isSecret,
        createdBy: req.user!.userId,
      })),
    );
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "logins",
      action: "login_group_added",
      summary: `Added login section "${group}" (${created.length} field${created.length === 1 ? "" : "s"}: ${created.map((c) => c.label).join(", ")})`,
      details: { group, labels: created.map((c) => c.label) },
    });
    return res.status(201).json({
      success: true,
      data: { fields: created.map((c) => serialize(c.toObject())) },
    });
  } catch {
    return res.status(500).json({ success: false });
  }
};

// PUT /clients/:id/extra-info-groups  { from: "Old name", to: "New name" }
export const renameClientExtraGroup = async (
  req: AuthRequest,
  res: Response,
) => {
  try {
    const access = await checkAccess(req);
    if (!access.ok)
      return res
        .status(access.status)
        .json({ success: false, message: access.message });

    const from = typeof req.body?.from === "string" ? req.body.from.trim() : "";
    const to = typeof req.body?.to === "string" ? req.body.to.trim() : "";
    if (!from)
      return res.status(400).json({ success: false, message: "Missing section" });
    if (!to || to.length > 100)
      return res.status(400).json({
        success: false,
        message: "Section name is required (max 100 characters)",
      });

    const result = await ClientExtraFieldModel.updateMany(
      { clientId: req.params.id, group: from },
      { $set: { group: to, updatedBy: req.user!.userId } },
    );
    if (result.matchedCount === 0)
      return res.status(404).json({ success: false });
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "logins",
      action: "login_group_renamed",
      summary: `Renamed login section "${from}" → "${to}"`,
      details: { from, to },
    });
    return res.json({ success: true });
  } catch {
    return res.status(500).json({ success: false });
  }
};

// DELETE /clients/:id/extra-info-groups?group=Name — removes the whole section.
export const deleteClientExtraGroup = async (
  req: AuthRequest,
  res: Response,
) => {
  try {
    const access = await checkAccess(req);
    if (!access.ok)
      return res
        .status(access.status)
        .json({ success: false, message: access.message });

    const group =
      typeof req.query?.group === "string" ? req.query.group.trim() : "";
    if (!group)
      return res.status(400).json({ success: false, message: "Missing section" });

    const result = await ClientExtraFieldModel.deleteMany({
      clientId: req.params.id,
      group,
    });
    if (result.deletedCount === 0)
      return res.status(404).json({ success: false });
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "logins",
      action: "login_group_deleted",
      summary: `Removed login section "${group}" (${result.deletedCount} field${result.deletedCount === 1 ? "" : "s"})`,
      details: { group },
    });
    return res.json({ success: true });
  } catch {
    return res.status(500).json({ success: false });
  }
};