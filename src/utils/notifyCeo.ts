import { AuthRequest } from "../types/auth";
import { User } from "../models/User";
import { ClientModel } from "../models/Client";
import { createNotification } from "../services/notificationService";
import { clientLabel } from "./clientLabel";

/**
 * Tell every active CEO that a SALES PERSON did something under a client
 * (added/edited a note, logged a call, set/changed a meeting, moved the
 * pipeline stage…).
 *
 * - Only fires when the actor is a sales person; the CEO's own actions and
 *   other roles' actions never notify anyone.
 * - Never throws and never blocks the real action: a failed notification is
 *   only logged. Await it before responding so serverless doesn't cut it off.
 *
 * `type` should be a `client_*` string so the notification bell links it to
 * the client's page (see the frontend's notificationLink.ts).
 */
export const notifyCeoOfSalesActivity = async (
  req: AuthRequest,
  p: {
    clientId: string;
    type:
      | "client_note"
      | "client_call"
      | "client_meeting"
      | "client_stage"
      | "client_activity";
    /** What happened, e.g. `added a note`. Rendered as "<Name> <what> on <Client>". */
    what: string;
    /** Optional short excerpt (a note body, a call summary…). */
    excerpt?: string;
  },
): Promise<void> => {
  try {
    if (req.user?.role !== "sales_person") return;
    const [ceos, actor, client] = await Promise.all([
      User.find({ role: "ceo", isActive: true }).select("_id").lean(),
      User.findById(req.user.userId).select("name").lean(),
      ClientModel.findById(p.clientId).select("name company").lean(),
    ]);
    if (!ceos.length) return;
    const who = actor?.name ?? "A sales person";
    const clientName = client ? clientLabel(client) : "a client";
    const excerpt = p.excerpt?.trim()
      ? `: "${p.excerpt.trim().slice(0, 140)}${p.excerpt.trim().length > 140 ? "…" : ""}"`
      : "";
    const message = `${who} ${p.what} on ${clientName}${excerpt}`;
    await Promise.all(
      ceos.map((c) =>
        createNotification(String(c._id), message, p.type, {
          clientId: p.clientId,
          actorId: req.user!.userId,
        }),
      ),
    );
  } catch (err) {
    console.error("❌ CEO activity notify failed:", err);
  }
};