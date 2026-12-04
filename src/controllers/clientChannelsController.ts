import { Response } from "express";
import mongoose from "mongoose";
import { AuthRequest } from "../types/auth";
import { canAccess } from "./clientController";
import { logClientActivity } from "../utils/clientAudit";
import { ClientNoteModel } from "../models/ClientNote";
import { ClientMeetingModel } from "../models/ClientMeeting";
import { MeetingModel } from "../models/Meeting";
import { getClientMeetingActivity } from "../services/meetingActivityService";
import { redactDeclineReasons } from "../services/meetingRsvpService";
import { ClientCallModel } from "../models/ClientCall";
import { TaskModel } from "../models/Task";
import { calculateTAT, formatTAT } from "../utils/tatCalculator";
import { withAuthorFallback } from "../services/departedStaffService";
import { ClientModel } from "../models/Client";
import { notifyCeoOfSalesActivity } from "../utils/notifyCeo";

/**
 * How long the lead has been idle waiting on this meeting: from when the
 * meeting was first set until it was marked done (or until now if it
 * hasn't happened yet). Rescheduling never resets this.
 */
const withIdleTime = (m: any) => {
  const obj = typeof m.toObject === "function" ? m.toObject() : m;
  const start = new Date(obj.createdAt);
  const end = obj.completedAt ? new Date(obj.completedAt) : new Date();
  const idleMinutes = Math.max(0, calculateTAT(start, end));
  return {
    ...obj,
    idleMinutes,
    idleFormatted: formatTAT(idleMinutes),
    idleStopped: obj.status === "done",
  };
};

const authorized = async (req: AuthRequest) =>
  canAccess(req.params.id, req.user!.userId, req.user!.role);

// ═══════════════════════════════════════════════════════════════
// NOTES — simple running log, separate from sales-stage notes
// ═══════════════════════════════════════════════════════════════

/** Id the notes tab uses for the client's profile note (Client.notes). */
const PROFILE_NOTE_ID = "profile";

export const getClientNotes = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const [notes, client] = await Promise.all([
    ClientNoteModel.find({ clientId: req.params.id })
      .populate("authorId", "name role profilePicture")
      .populate("editedBy", "name")
      .sort({ createdAt: -1 })
      .lean(),
    ClientModel.findById(req.params.id)
      .select("notes notesUpdatedAt notesUpdatedBy createdAt createdBy")
      .populate("notesUpdatedBy", "name role profilePicture")
      .populate("createdBy", "name role profilePicture")
      .lean(),
  ]);

  const list: any[] = notes.map((n) => withAuthorFallback(n));

  // The note typed on the client's profile (when the client/lead was added,
  // or later via "edit client") lives on the Client itself, not in the notes
  // collection. Surface it here so the profile and the Notes tab always agree.
  if (client?.notes?.trim()) {
    const when = client.notesUpdatedAt ?? client.createdAt;
    list.push(
      withAuthorFallback({
        _id: PROFILE_NOTE_ID,
        body: client.notes,
        isProfileNote: true,
        createdAt: when,
        updatedAt: when,
        authorId: client.notesUpdatedBy ?? client.createdBy,
      }),
    );
    list.sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }

  return res.json({ success: true, data: { notes: list } });
};

export const createClientNote = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const { body } = req.body as { body: string };
  if (!body?.trim())
    return res
      .status(400)
      .json({ success: false, message: "Note body is required" });
  const note = await ClientNoteModel.create({
    clientId: req.params.id,
    authorId: req.user!.userId,
    body: body.trim(),
  });
  await logClientActivity(req, {
    clientId: req.params.id,
    category: "note",
    action: "note_added",
    summary: `Added note: "${body.trim().slice(0, 200)}"`,
  });
  await notifyCeoOfSalesActivity(req, {
    clientId: req.params.id,
    type: "client_note",
    what: "added a note",
    excerpt: body,
  });
  const populated = await note.populate("authorId", "name role profilePicture");
  return res.status(201).json({ success: true, data: { note: populated } });
};

// PUT /clients/:id/notes/:noteId  { body }
// Edits a note and stamps when (and by whom). The author or the CEO may edit a
// note; the profile note follows the same rule as "edit client" (CEO, or a
// sales person with access to the client).
export const updateClientNote = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const { body } = req.body as { body: string };
  const text = typeof body === "string" ? body.trim() : "";
  if (!text)
    return res
      .status(400)
      .json({ success: false, message: "Note body is required" });

  const { role, userId } = req.user!;
  const now = new Date();

  if (req.params.noteId === PROFILE_NOTE_ID) {
    if (role !== "ceo" && role !== "sales_person")
      return res.status(403).json({
        success: false,
        message: "Only the CEO or the sales person can edit this note",
      });
    const before = await ClientModel.findById(req.params.id).select("notes");
    if (!before) return res.status(404).json({ success: false });
    if ((before.notes ?? "").trim() === text)
      return res.json({ success: true, data: { unchanged: true } });
    await ClientModel.updateOne(
      { _id: req.params.id },
      { $set: { notes: text, notesUpdatedAt: now, notesUpdatedBy: userId } },
    );
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "note",
      action: "note_updated",
      summary: `Updated profile note: "${text.slice(0, 200)}"`,
    });
    await notifyCeoOfSalesActivity(req, {
      clientId: req.params.id,
      type: "client_note",
      what: "updated a note",
      excerpt: text,
    });
    return res.json({ success: true, data: { editedAt: now } });
  }

  if (!mongoose.Types.ObjectId.isValid(req.params.noteId))
    return res.status(404).json({ success: false });
  const note = await ClientNoteModel.findOne({
    _id: req.params.noteId,
    clientId: req.params.id,
  });
  if (!note) return res.status(404).json({ success: false });
  if (role !== "ceo" && String(note.authorId) !== userId)
    return res.status(403).json({
      success: false,
      message: "You can only edit your own notes",
    });
  if (note.body === text)
    return res.json({ success: true, data: { unchanged: true } });

  note.body = text;
  note.editedAt = now;
  note.editedBy = new mongoose.Types.ObjectId(userId);
  await note.save();
  await logClientActivity(req, {
    clientId: req.params.id,
    category: "note",
    action: "note_updated",
    summary: `Updated note: "${text.slice(0, 200)}"`,
  });
  await notifyCeoOfSalesActivity(req, {
    clientId: req.params.id,
    type: "client_note",
    what: "updated a note",
    excerpt: text,
  });
  const populated = await note.populate([
    { path: "authorId", select: "name role profilePicture" },
    { path: "editedBy", select: "name" },
  ]);
  return res.json({ success: true, data: { note: populated } });
};

export const deleteClientNote = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  if (
    req.params.noteId === PROFILE_NOTE_ID ||
    !mongoose.Types.ObjectId.isValid(req.params.noteId)
  )
    return res.status(400).json({
      success: false,
      message: "This note is part of the client's details and can't be deleted here",
    });
  const removedNote = await ClientNoteModel.findOneAndDelete({
    _id: req.params.noteId,
    clientId: req.params.id,
  });
  if (removedNote)
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "note",
      action: "note_deleted",
      summary: `Deleted note: "${String(removedNote.body).slice(0, 200)}"`,
    });
  return res.json({ success: true });
};

// ═══════════════════════════════════════════════════════════════
// MEETINGS
//
// Two sources, on purpose:
//   - ClientMeetingModel: a manual log, for meetings that happened
//     off-system (a hallway chat, a meeting booked elsewhere) that
//     someone wants a record of after the fact.
//   - MeetingModel (below, getClientScheduledMeetings): every meeting
//     actually scheduled through the Meeting & Calendar module with
//     this client attached — populated automatically, live status/
//     RSVPs, zero manual entry. This is the primary path; the manual
//     log is the fallback for things that never went through the
//     calendar at all.
// ═══════════════════════════════════════════════════════════════

export const getClientMeetings = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const meetings = await ClientMeetingModel.find({ clientId: req.params.id })
    .populate("authorId", "name role profilePicture")
    .sort({ scheduledAt: -1 })
    .lean();
  return res.json({
    success: true,
    data: {
      meetings: meetings.map((m) => withIdleTime(withAuthorFallback(m))),
    },
  });
};

/**
 * Meetings auto-synced from the Meeting & Calendar module for this
 * client — no manual entry involved. This is what a client's
 * "activity timeline" for meetings should actually show.
 */
export const getClientScheduledMeetings = async (
  req: AuthRequest,
  res: Response,
) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const meetings = await MeetingModel.find({ clientId: req.params.id })
    .populate("organizer", "name email role")
    .populate("attendees.userId", "name email role")
    .sort({ startTime: -1 })
    .lean();
  // Same idle rule as manual meetings: clock starts when the meeting was
  // first set and stops when it's completed (cancelled meetings stop it
  // too). Rescheduling doesn't reset it.
  const withIdle = meetings.map((m: any) => {
    const stopped = m.status === "completed" || m.status === "cancelled";
    const end = stopped ? new Date(m.updatedAt) : new Date();
    const idleMinutes = Math.max(0, calculateTAT(new Date(m.createdAt), end));
    return {
      // Decline reasons are for the organizer only, not everyone who can
      // see this client's timeline.
      ...redactDeclineReasons(m, req.user!.userId),
      idleMinutes,
      idleFormatted: formatTAT(idleMinutes),
      idleStopped: stopped,
    };
  });
  return res.json({ success: true, data: { meetings: withIdle } });
};

/**
 * The automatic activity trail (created / invited / accepted /
 * declined / rescheduled / cancelled / completed) for every meeting
 * tied to this client — this is what makes the timeline "automatic"
 * rather than something someone has to write up.
 */
export const getClientMeetingActivityFeed = async (
  req: AuthRequest,
  res: Response,
) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const activity = await getClientMeetingActivity(req.params.id);
  return res.json({ success: true, data: { activity } });
};

export const createClientMeeting = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const { title, scheduledAt, attendees, location, outcome, notes } =
    req.body as {
      title: string;
      scheduledAt: string;
      attendees?: string[] | string;
      location?: string;
      outcome?: string;
      notes?: string;
    };
  if (!title?.trim() || !scheduledAt)
    return res
      .status(400)
      .json({ success: false, message: "Title and date/time are required" });
  const meeting = await ClientMeetingModel.create({
    clientId: req.params.id,
    authorId: req.user!.userId,
    title: title.trim(),
    scheduledAt: new Date(scheduledAt),
    originalScheduledAt: new Date(scheduledAt),
    attendees: Array.isArray(attendees)
      ? attendees
      : attendees
        ? String(attendees)
            .split(",")
            .map((a) => a.trim())
            .filter(Boolean)
        : [],
    location,
    outcome,
    notes,
  });
  await logClientActivity(req, {
    clientId: req.params.id,
    category: "meeting",
    action: "meeting_logged",
    summary: `Logged meeting "${title.trim()}" for ${new Date(scheduledAt).toISOString()}`,
    details: { location, attendees: meeting.attendees },
  });
  await notifyCeoOfSalesActivity(req, {
    clientId: req.params.id,
    type: "client_meeting",
    what: "logged a meeting",
    excerpt: title,
  });
  const populated = await meeting.populate(
    "authorId",
    "name role profilePicture",
  );
  return res
    .status(201)
    .json({ success: true, data: { meeting: withIdleTime(populated) } });
};

/**
 * Roles allowed to edit/delete a meeting's full details. Sales people
 * are deliberately NOT in here — see the restricted branch below.
 */
const SALES_ROLE = "sales_person";

export const updateClientMeeting = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });

  const existing = await ClientMeetingModel.findOne({
    _id: req.params.meetingId,
    clientId: req.params.id,
  });
  if (!existing) return res.status(404).json({ success: false });

  const userId = req.user!.userId;
  const body = req.body as {
    scheduledAt?: string;
    comment?: string;
    status?: "scheduled" | "done";
    [k: string]: unknown;
  };

  if (req.user!.role === SALES_ROLE) {
    // Sales: only (1) change the date, (2) comment, (3) mark done.
    // Everything else in the body is ignored on purpose — no title,
    // attendee, location, outcome or notes edits.
    const comment = body.comment?.trim();
    const newDate = body.scheduledAt ? new Date(body.scheduledAt) : undefined;
    if (newDate && Number.isNaN(newDate.getTime()))
      return res.status(400).json({ success: false, message: "Invalid date" });

    const dateChanged =
      !!newDate && newDate.getTime() !== existing.scheduledAt.getTime();

    if (existing.status === "done" && dateChanged)
      return res.status(400).json({
        success: false,
        message: "This meeting is already marked done — its date is locked",
      });

    if (dateChanged && !comment)
      return res.status(400).json({
        success: false,
        message: "A comment explaining the date change is required",
      });

    if (!dateChanged && !comment && body.status !== "done")
      return res.status(400).json({
        success: false,
        message:
          "Nothing to update — change the date, add a comment or mark it done",
      });

    if (!existing.originalScheduledAt)
      existing.originalScheduledAt = existing.scheduledAt;

    if (dateChanged && newDate) {
      existing.rescheduleHistory.push({
        from: existing.scheduledAt,
        to: newDate,
        comment: comment!,
        changedBy: new mongoose.Types.ObjectId(userId),
        changedAt: new Date(),
      });
      existing.scheduledAt = newDate;
    } else if (comment) {
      existing.comments.push({
        body: comment,
        authorId: new mongoose.Types.ObjectId(userId),
        createdAt: new Date(),
      });
    }

    if (body.status === "done" && existing.status !== "done") {
      existing.status = "done";
      existing.completedAt = new Date();
    }

    await existing.save();
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "meeting",
      action: dateChanged ? "meeting_rescheduled" : body.status === "done" ? "meeting_done" : "meeting_commented",
      summary: dateChanged
        ? `Rescheduled meeting "${existing.title}" — reason: ${comment}`
        : body.status === "done"
          ? `Marked meeting "${existing.title}" as done`
          : `Commented on meeting "${existing.title}": "${(comment ?? "").slice(0, 200)}"`,
    });
    await notifyCeoOfSalesActivity(req, {
      clientId: req.params.id,
      type: "client_meeting",
      what: dateChanged
        ? `rescheduled meeting "${existing.title}"`
        : body.status === "done"
          ? `marked meeting "${existing.title}" as done`
          : `commented on meeting "${existing.title}"`,
      excerpt: comment,
    });
    const populated = await existing.populate(
      "authorId",
      "name role profilePicture",
    );
    return res.json({
      success: true,
      data: { meeting: withIdleTime(populated) },
    });
  }

  // Everyone else who can access the client keeps full edit rights,
  // but the tracking fields can't be forged through a raw $set.
  const {
    rescheduleHistory: _rh,
    comments: _c,
    completedAt: _ca,
    originalScheduledAt: _oa,
    comment,
    ...safe
  } = body as Record<string, unknown>;
  const update: Record<string, unknown> = { ...safe };
  if (safe.status === "done" && existing.status !== "done")
    update.completedAt = new Date();
  if (safe.status === "scheduled") update.completedAt = undefined;

  const meeting = await ClientMeetingModel.findOneAndUpdate(
    { _id: req.params.meetingId, clientId: req.params.id },
    { $set: update },
    { new: true, runValidators: true },
  ).populate("authorId", "name role profilePicture");
  if (!meeting) return res.status(404).json({ success: false });
  await logClientActivity(req, {
    clientId: req.params.id,
    category: "meeting",
    action: "meeting_updated",
    summary: `Updated meeting "${meeting.title}" (${Object.keys(update).join(", ")})`,
  });
  return res.json({ success: true, data: { meeting: withIdleTime(meeting) } });
};

export const deleteClientMeeting = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  // Once a sales person has set a meeting they cannot remove it —
  // otherwise the idle-time record for the lead could be wiped.
  if (req.user!.role === SALES_ROLE)
    return res.status(403).json({
      success: false,
      message:
        "Sales can't delete meetings once set — change the date and add a comment instead",
    });
  const removedMtg = await ClientMeetingModel.findOneAndDelete({
    _id: req.params.meetingId,
    clientId: req.params.id,
  });
  if (removedMtg)
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "meeting",
      action: "meeting_deleted",
      summary: `Deleted logged meeting "${removedMtg.title}"`,
    });
  return res.json({ success: true });
};

// ═══════════════════════════════════════════════════════════════
// CALLS
// ═══════════════════════════════════════════════════════════════

export const getClientCalls = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const calls = await ClientCallModel.find({ clientId: req.params.id })
    .populate("authorId", "name role profilePicture")
    .sort({ calledAt: -1 })
    .lean();
  return res.json({
    success: true,
    data: { calls: calls.map((c) => withAuthorFallback(c)) },
  });
};

export const createClientCall = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const { direction, calledAt, durationMinutes, summary } = req.body as {
    direction: "outbound" | "inbound";
    calledAt: string;
    durationMinutes?: number;
    summary: string;
  };
  if (!direction || !calledAt || !summary?.trim())
    return res.status(400).json({
      success: false,
      message: "Direction, date/time, and summary are required",
    });
  const call = await ClientCallModel.create({
    clientId: req.params.id,
    authorId: req.user!.userId,
    direction,
    calledAt: new Date(calledAt),
    durationMinutes,
    summary: summary.trim(),
  });
  await logClientActivity(req, {
    clientId: req.params.id,
    category: "call",
    action: "call_logged",
    summary: `Logged ${direction} call${durationMinutes ? ` (${durationMinutes} min)` : ""}: "${summary.trim().slice(0, 200)}"`,
  });
  await notifyCeoOfSalesActivity(req, {
    clientId: req.params.id,
    type: "client_call",
    what: `logged an ${direction} call`,
    excerpt: summary,
  });
  const populated = await call.populate("authorId", "name role profilePicture");
  return res.status(201).json({ success: true, data: { call: populated } });
};

export const deleteClientCall = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const removedCall = await ClientCallModel.findOneAndDelete({
    _id: req.params.callId,
    clientId: req.params.id,
  });
  if (removedCall)
    await logClientActivity(req, {
      clientId: req.params.id,
      category: "call",
      action: "call_deleted",
      summary: `Deleted logged ${removedCall.direction} call`,
    });
  return res.json({ success: true });
};

// ═══════════════════════════════════════════════════════════════
// TASKS — proxies the existing Task system, filtered to this client.
// Creating/updating tasks still goes through the normal /tasks
// endpoints (with clientId in the body); this just lists them here.
// ═══════════════════════════════════════════════════════════════

export const getClientTasks = async (req: AuthRequest, res: Response) => {
  if (!(await authorized(req)))
    return res.status(403).json({ success: false, message: "Access denied" });
  const tasks = await TaskModel.find({
    clientId: new mongoose.Types.ObjectId(req.params.id),
  })
    .populate("assignedBy", "name role")
    .populate("assignedTo", "name role")
    .sort({ createdAt: -1 })
    .lean();
  return res.json({ success: true, data: { tasks } });
};