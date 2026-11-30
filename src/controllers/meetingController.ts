import { Response, NextFunction } from "express";
import mongoose from "mongoose";
import { AuthRequest } from "../types/auth";
import { MeetingModel, IMeeting, RsvpStatus } from "../models/Meeting";
import { User } from "../models/User";
import { SupervisorMapping } from "../models/SupervisorMapping";
import { createNotification } from "../services/notificationService";
import {
  checkConflicts,
  suggestAvailableSlots,
  expandRecurrence,
  newSeriesId,
  RecurrenceRuleInput,
} from "../services/calendarService";
import {
  sendMeetingInviteEmail,
  sendMeetingUpdatedEmail,
  sendMeetingPostponedEmail,
  sendMeetingCancelledEmail,
  getCompanyGroupAddress,
} from "../services/emailService";
import {
  logMeetingActivity,
  getMeetingActivity,
} from "../services/meetingActivityService";
import {
  parseRsvpInput,
  recordRsvp,
  redactDeclineReasons,
} from "../services/meetingRsvpService";
import { createRsvpToken, RsvpTokenActor } from "../utils/meetingRsvpToken";
import {
  pushNewMeetingsToZoho,
  syncUpdatedMeetingToZoho,
  removeMeetingsFromZoho,
} from "../services/meetingZohoSyncService";
import {
  getZohoCalendarSession,
  createZohoEvent,
  deleteZohoEvent,
  zohoMeetingJoinLink,
} from "../services/zohoCalendarService";
import { formatEatDateTime, formatEatTime } from "../utils/eatTime";
import {
  isVirtualLocation,
  VIRTUAL_MEETING_LINK_REQUIRED_MESSAGE,
} from "../utils/virtualMeeting";

// A recurring series is capped so "invite everyone, repeat forever"
// can't silently generate an unbounded number of documents — see
// calendarService.expandRecurrence for the actual cap.
const MAX_RECURRING_OCCURRENCES = 52;

const idOf = (v: unknown): string =>
  v && typeof v === "object" && "_id" in (v as any)
    ? String((v as any)._id)
    : String(v);

/**
 * Token for the Accept / Decline buttons in an invitation email. If one
 * can't be made (e.g. JWT_SECRET missing), the email still goes out —
 * without the buttons — rather than failing the whole create/update.
 */
const safeRsvpToken = (
  meetingId: string,
  actor: RsvpTokenActor,
): string | undefined => {
  try {
    return createRsvpToken(meetingId, actor);
  } catch (err) {
    console.error("Could not create RSVP token:", err);
    return undefined;
  }
};

const populateMeeting = (query: any) =>
  query
    .populate("organizer", "name email role")
    .populate("attendees.userId", "name email role")
    .populate("clientId", "name company");

const canManageMeeting = (meeting: { organizer: unknown }, userId: string) =>
  idOf(meeting.organizer) === userId;

const isParticipant = (
  meeting: { organizer: unknown; attendees: { userId: unknown }[] },
  userId: string,
) =>
  idOf(meeting.organizer) === userId ||
  meeting.attendees.some((a) => idOf(a.userId) === userId);

/**
 * An organization-wide meeting is emailed ONCE, to the company group address
 * (the group delivers it to every member), instead of one email per user.
 * Individually-addressed recipients that aren't system users — external
 * attendees — are kept as they are. The group copy carries no personal
 * Accept/Decline link (it isn't addressed to one person); members answer from
 * the "View & Respond" link or inside the app.
 */
const collapseToGroup = <
  T extends { toEmail: string; toName: string; isExternal: boolean },
>(
  organizationWide: boolean | undefined,
  recipients: T[],
): T[] => {
  const group = getCompanyGroupAddress();
  if (!organizationWide || !group) return recipients;
  return [
    {
      toEmail: group,
      toName: "everyone",
      isExternal: false,
      isNew: false,
      actor: undefined,
    } as unknown as T,
    ...recipients.filter((r) => r.isExternal),
  ];
};

/**
 * Resolves the final, deduplicated set of attendee user IDs an
 * organizer is allowed to invite, expanding any department/org-wide
 * targeting requested. Everything is open: anyone can invite any active
 * user, a whole department, or the whole organization.
 */
const resolveAttendeeIds = async (
  _role: string,
  actorId: string,
  requestedAttendeeIds: string[],
  targetDepartments: string[],
  organizationWide: boolean,
): Promise<{ ids: string[]; error?: string }> => {
  const ids = new Set<string>(requestedAttendeeIds.filter(Boolean));

  if (organizationWide) {
    const everyone = await User.find({ isActive: true, _id: { $ne: actorId } })
      .select("_id")
      .lean();
    everyone.forEach((u) => ids.add(String(u._id)));
  } else if (targetDepartments.length > 0) {
    const members = await User.find({
      isActive: true,
      department: { $in: targetDepartments },
      _id: { $ne: actorId },
    })
      .select("_id")
      .lean();
    members.forEach((u) => ids.add(String(u._id)));
  }

  ids.delete(actorId); // organizer is implicit, not a listed attendee
  return { ids: [...ids] };
};

// ─────────────────────────────────────────────────────────────────
// CREATE
// ─────────────────────────────────────────────────────────────────
export const createMeeting = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const actorId = req.user!.userId;
    const role = req.user!.role;

    const {
      title,
      description,
      agenda,
      startTime,
      endTime,
      location,
      meetingLink,
      conferenceProvider,
      calendarEventUid,
      attendeeIds = [],
      targetDepartments = [],
      organizationWide = false,
      recurrence,
      reminderMinutesBefore,
      clientId,
      externalAttendees = [],
      force = false,
    } = req.body as {
      title: string;
      description?: string;
      agenda?: string;
      startTime: string;
      endTime: string;
      location?: string;
      meetingLink?: string;
      conferenceProvider?: "custom" | "zoho_meeting" | "google_meet";
      calendarEventUid?: string;
      attendeeIds?: string[];
      targetDepartments?: string[];
      organizationWide?: boolean;
      recurrence?: RecurrenceRuleInput;
      reminderMinutesBefore?: number;
      clientId?: string;
      externalAttendees?: { email: string; name?: string }[];
      force?: boolean;
    };

    const cleanExternalAttendees = externalAttendees
      .filter((e) => e && typeof e.email === "string" && e.email.includes("@"))
      .map((e) => ({
        email: e.email.trim().toLowerCase(),
        name: e.name?.trim(),
      }));

    if (!title || !startTime || !endTime) {
      res.status(400).json({
        success: false,
        message: "title, startTime and endTime are required",
      });
      return;
    }

    const start = new Date(startTime);
    const end = new Date(endTime);
    if (
      Number.isNaN(start.getTime()) ||
      Number.isNaN(end.getTime()) ||
      end <= start
    ) {
      res.status(400).json({
        success: false,
        message: "endTime must be after startTime",
      });
      return;
    }

    // A virtual meeting must come with a join link — otherwise invitees
    // would receive an invitation they can't act on.
    if (isVirtualLocation(location) && !meetingLink?.trim()) {
      res.status(400).json({
        success: false,
        message: VIRTUAL_MEETING_LINK_REQUIRED_MESSAGE,
      });
      return;
    }

    const { ids: resolvedAttendeeIds, error } = await resolveAttendeeIds(
      role,
      actorId,
      attendeeIds,
      targetDepartments,
      organizationWide,
    );
    if (error) {
      res.status(403).json({ success: false, message: error });
      return;
    }

    // ── Conflict check ────────────────────────────────────────────
    // Always check the organizer too — they shouldn't double-book
    // themselves either.
    const participantIds = [actorId, ...resolvedAttendeeIds];
    const conflicts = await checkConflicts(participantIds, start, end);

    if (conflicts.length > 0 && !force) {
      const suggestions = await suggestAvailableSlots(
        participantIds,
        Math.round((end.getTime() - start.getTime()) / 60_000),
        start,
      );
      res.status(409).json({
        success: false,
        message: "One or more participants have a scheduling conflict",
        data: { conflicts, suggestions },
      });
      return;
    }

    // ── Recurrence expansion ────────────────────────────────────
    const rule = recurrence ?? { frequency: "none" as const };
    const occurrences = expandRecurrence(start, end, rule);
    const isSeries = rule.frequency && rule.frequency !== "none";
    const seriesId = isSeries ? newSeriesId() : undefined;

    const attendeesSubdoc = resolvedAttendeeIds.map((userId) => ({
      userId: new mongoose.Types.ObjectId(userId),
      status: "pending" as RsvpStatus,
      invitedAt: new Date(),
    }));

    const docs = occurrences
      .slice(0, MAX_RECURRING_OCCURRENCES)
      .map((occ, index) => ({
        title,
        description,
        agenda,
        organizer: new mongoose.Types.ObjectId(actorId),
        attendees: attendeesSubdoc,
        externalAttendees: cleanExternalAttendees,
        startTime: occ.startTime,
        endTime: occ.endTime,
        location,
        meetingLink,
        // Every occurrence shares the same join link, so every one keeps
        // its provider. Only the first can own the pre-generated Zoho
        // Meeting event though (calendarEventUid); the rest get their own
        // plain Zoho event below, with the same link in the description.
        conferenceProvider: meetingLink ? conferenceProvider : undefined,
        calendarEventUid: index === 0 ? calendarEventUid : undefined,
        status: "scheduled" as const,
        recurrence: {
          frequency: rule.frequency ?? "none",
          interval: rule.interval ?? 1,
          daysOfWeek: rule.daysOfWeek ?? [],
          endDate: rule.endDate ? new Date(rule.endDate) : undefined,
          count: rule.count,
        },
        seriesId,
        isRecurringInstance: Boolean(isSeries),
        occurrenceIndex: isSeries ? index : undefined,
        targetDepartments,
        organizationWide,
        reminderMinutesBefore: reminderMinutesBefore ?? 15,
        reminderSent: false,
        clientId: clientId ? new mongoose.Types.ObjectId(clientId) : undefined,
      }));

    const created = await MeetingModel.insertMany(docs);

    // One Zoho event per occurrence on the organizer's calendar
    // (best-effort, awaited — see services/meetingZohoSyncService.ts).
    await pushNewMeetingsToZoho(created as unknown as IMeeting[], actorId);

    const organizerUser = await User.findById(actorId)
      .select("name email")
      .lean();
    const firstMeeting = created[0];

    // Notify each invited attendee once (about the first occurrence —
    // avoids spamming N notifications for an N-occurrence series).
    await Promise.all(
      resolvedAttendeeIds.map((userId) =>
        createNotification(
          userId,
          `${organizerUser?.name ?? "Someone"} invited you to "${title}"${
            isSeries ? " (recurring)" : ""
          } on ${formatEatDateTime(start)}`,
          "meeting_invite",
          {
            meetingId: String(firstMeeting._id),
            seriesId: seriesId ? String(seriesId) : undefined,
            title,
            startTime: start,
            endTime: end,
            organizerName: organizerUser?.name,
          },
        ),
      ),
    );

    // Email invitations — internal attendees (by their account email)
    // and any external, non-system-user attendees invited by address.
    // Awaited (not fire-and-forget): Vercel freezes the function once the
    // response is sent, which silently dropped these invites. Failures are
    // still caught below, so a bad SMTP server can't stop the meeting from
    // being created — and SMTP timeouts are capped at ~10-20s.
    await (async () => {
      const invitedUsers = await User.find({
        _id: { $in: resolvedAttendeeIds },
      })
        .select("name email")
        .lean();
      const recipients = collapseToGroup(organizationWide, [
        ...invitedUsers
          .filter((u) => u.email)
          .map((u) => ({
            toEmail: u.email as string,
            toName: u.name,
            isExternal: false,
            actor: { kind: "user", userId: String(u._id) } as RsvpTokenActor,
          })),
        ...cleanExternalAttendees.map((e) => ({
          toEmail: e.email,
          toName: e.name ?? e.email,
          isExternal: true,
          actor: { kind: "external", email: e.email } as RsvpTokenActor,
        })),
      ]);
      await Promise.all(
        recipients.map((r) =>
          sendMeetingInviteEmail({
            toEmail: r.toEmail,
            toName: r.toName,
            meetingId: String(firstMeeting._id),
            title,
            organizerName: organizerUser?.name ?? "A colleague",
            organizerEmail: organizerUser?.email,
            startTime: start,
            endTime: end,
            location,
            meetingLink,
            isRecurring: Boolean(isSeries),
            isExternal: r.isExternal,
            rsvpToken: r.actor
              ? safeRsvpToken(String(firstMeeting._id), r.actor)
              : undefined,
          }),
        ),
      );
    })().catch((err) =>
      console.error("Meeting invite email batch failed:", err),
    );

    // Automatic activity trail (spec: meetings should never require
    // manual logging — every lifecycle event writes itself here).
    await logMeetingActivity({
      meetingId: firstMeeting._id,
      seriesId,
      clientId: clientId || undefined,
      actorId,
      action: "meeting_created",
      message: `${organizerUser?.name ?? "Someone"} scheduled "${title}"${
        isSeries ? ` (recurring, ${created.length} occurrence(s))` : ""
      } for ${formatEatDateTime(start)}`,
      details: {
        attendeeCount: resolvedAttendeeIds.length,
        externalAttendeeCount: cleanExternalAttendees.length,
      },
    });
    if (resolvedAttendeeIds.length > 0 || cleanExternalAttendees.length > 0) {
      await logMeetingActivity({
        meetingId: firstMeeting._id,
        seriesId,
        clientId: clientId || undefined,
        actorId,
        action: "invitation_sent",
        message: `Invitations sent to ${resolvedAttendeeIds.length + cleanExternalAttendees.length} participant(s)`,
      });
    }

    const populated = await populateMeeting(
      MeetingModel.findById(firstMeeting._id),
    );

    res.status(201).json({
      success: true,
      message:
        created.length > 1
          ? `Meeting series created (${created.length} occurrences)`
          : "Meeting created",
      data: { meeting: populated, occurrenceCount: created.length },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// ZOHO MEETING — creates a real Zoho Meeting (a Zoho Calendar event with
// a meeting attached) via the organizer's own connected Zoho Calendar
// (see services/zohoCalendarService.ts), for use as this meeting's
// meetingLink. Called from the create/edit form *before* the meeting
// itself is saved, so the returned link + calendarEventUid are just
// handed back to the client to include in the createMeeting /
// updateMeeting payload — this endpoint does not touch MeetingModel.
// ─────────────────────────────────────────────────────────────────
export const generateZohoMeetingLink = async (
  req: AuthRequest,
  res: Response,
  _next: NextFunction,
): Promise<void> => {
  try {
    const actorId = req.user!.userId;
    const {
      title,
      startTime,
      endTime,
      attendeeIds = [],
    } = req.body as {
      title?: string;
      startTime?: string;
      endTime?: string;
      attendeeIds?: string[];
    };

    if (!title || !startTime || !endTime) {
      res.status(400).json({
        success: false,
        message: "title, startTime and endTime are required",
      });
      return;
    }
    const start = new Date(startTime);
    const end = new Date(endTime);
    if (
      Number.isNaN(start.getTime()) ||
      Number.isNaN(end.getTime()) ||
      end <= start
    ) {
      res.status(400).json({
        success: false,
        message: "endTime must be after startTime",
      });
      return;
    }

    const session = await getZohoCalendarSession(actorId);
    if (!session) {
      res.status(409).json({
        success: false,
        message:
          "Connect your Zoho Calendar first to generate a Zoho Meeting link",
        data: { needsCalendarConnect: true },
      });
      return;
    }

    const attendeeUsers = attendeeIds.length
      ? await User.find({ _id: { $in: attendeeIds } })
          .select("email")
          .lean()
      : [];

    const event = await createZohoEvent({
      session,
      withZohoMeeting: true,
      title,
      startTime: start,
      endTime: end,
      attendeeEmails: attendeeUsers
        .map((u) => u.email?.toLowerCase())
        .filter((e): e is string => !!e && e !== session.email),
    });

    if (!event.meetingKey) {
      // The event was created but Zoho didn't attach a meeting (e.g. the
      // account has no Zoho Meeting access). Don't leave it behind.
      await deleteZohoEvent({ session, uid: event.uid, etag: event.etag }).catch(
        () => undefined,
      );
      res.status(502).json({
        success: false,
        message:
          "Zoho didn't create a meeting for this event — check that Zoho Meeting is enabled for your account, then reconnect Zoho Calendar",
      });
      return;
    }

    res.json({
      success: true,
      message: "Zoho Meeting link created",
      data: {
        meetingLink: zohoMeetingJoinLink(event.meetingKey),
        calendarEventUid: event.uid,
      },
    });
  } catch (err: any) {
    console.error(
      "Zoho Meeting link generation failed:",
      err?.response?.data || err?.message || err,
    );
    res.status(502).json({
      success: false,
      message:
        "Couldn't create a Zoho Meeting link right now — check your Zoho Calendar connection and try again",
    });
  }
};

// ─────────────────────────────────────────────────────────────────
// DISCARD A PENDING ZOHO MEETING — generateZohoMeetingLink above creates
// the calendar event *before* the meeting is saved, so if the organizer
// regenerates the link or abandons the form, that event would otherwise
// be left behind on their Zoho Calendar. The form calls this to clean it
// up. Refuses to touch an event that a saved meeting is using, and never
// surfaces Zoho errors (it's cleanup only).
// ─────────────────────────────────────────────────────────────────
export const discardZohoMeetingLink = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { eventUid } = req.params;
    if (!eventUid) {
      res
        .status(400)
        .json({ success: false, message: "eventUid is required" });
      return;
    }

    const inUse = await MeetingModel.exists({ calendarEventUid: eventUid });
    if (inUse) {
      res.status(409).json({
        success: false,
        message: "That meeting link belongs to a saved meeting",
      });
      return;
    }

    let deleted = false;
    try {
      const session = await getZohoCalendarSession(req.user!.userId);
      if (session) {
        await deleteZohoEvent({ session, uid: eventUid });
        deleted = true;
      }
    } catch (err: any) {
      console.error(
        "Discarding unused Zoho Meeting event failed:",
        err?.response?.data || err?.message || err,
      );
    }
    res.json({ success: true, data: { deleted } });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// CHECK AVAILABILITY (used live by the create/edit form, no meeting
// is created — just returns conflicts + suggested alternative slots)
// ─────────────────────────────────────────────────────────────────
export const checkAvailability = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const {
      attendeeIds = [],
      startTime,
      endTime,
      excludeMeetingId,
    } = req.body as {
      attendeeIds: string[];
      startTime: string;
      endTime: string;
      excludeMeetingId?: string;
    };

    if (!startTime || !endTime) {
      res.status(400).json({
        success: false,
        message: "startTime and endTime are required",
      });
      return;
    }

    const start = new Date(startTime);
    const end = new Date(endTime);
    const participantIds = [...new Set([req.user!.userId, ...attendeeIds])];

    const conflicts = await checkConflicts(
      participantIds,
      start,
      end,
      excludeMeetingId,
    );

    const suggestions =
      conflicts.length > 0
        ? await suggestAvailableSlots(
            participantIds,
            Math.round((end.getTime() - start.getTime()) / 60_000),
            start,
          )
        : [];

    res.json({
      success: true,
      message:
        conflicts.length > 0
          ? "Conflicts found"
          : "All participants are available",
      data: { conflicts, suggestions, hasConflicts: conflicts.length > 0 },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// READ — calendar range view (mine as organizer + invited)
// ─────────────────────────────────────────────────────────────────
export const getMeetings = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const userId = req.user!.userId;
    const { from, to, status, mine, clientId } = req.query as Record<
      string,
      string
    >;

    const filter: Record<string, unknown> = {};

    if (clientId) {
      // Scoped lookup for a client's auto-synced meetings (CRM
      // integration). Anyone who can see the client record should be
      // able to see its meetings — sales/CEO/tech get the full list;
      // everyone else only sees client meetings they're actually on.
      const role = req.user!.role;
      const isClientFacingRole =
        role === "ceo" || role === "tech" || role === "sales_person";
      filter["clientId"] = clientId;
      if (!isClientFacingRole) {
        filter["$or"] = [{ organizer: userId }, { "attendees.userId": userId }];
      }
    } else if (mine === "true") {
      // Explicit "just show me mine" override — available to everyone
      // regardless of role, since even a CEO sometimes wants their own
      // agenda instead of the whole org's.
      filter["organizer"] = userId;
    } else {
      // Default calendar visibility, matching the same rule used by
      // getMeeting (single) and analyticsController's meetingFilter:
      // ceo/tech see the organisation's full calendar, a supervisor
      // additionally sees their team's meetings, everyone else sees
      // only what they organize or are invited to.
      const role = req.user!.role;
      if (role === "ceo" || role === "tech") {
        // No filter — full org visibility.
      } else if (role === "supervisor") {
        const mappings = await SupervisorMapping.find({
          supervisorId: userId,
          status: "active",
        }).select("subordinateId");
        const ids = [
          ...mappings.map((m) => m.subordinateId),
          new mongoose.Types.ObjectId(userId),
        ];
        filter["$or"] = [
          { organizer: { $in: ids } },
          { "attendees.userId": { $in: ids } },
        ];
      } else {
        filter["$or"] = [{ organizer: userId }, { "attendees.userId": userId }];
      }
    }

    // A meeting is "in range" if it starts before `to` and ends after
    // `from` — overlap semantics, not strict containment, so a
    // multi-day or long meeting that merely spans into the visible
    // window still shows up.
    if (to) filter["startTime"] = { $lt: new Date(to) };
    if (from) filter["endTime"] = { $gt: new Date(from) };

    if (status) filter["status"] = status;

    const meetings = await populateMeeting(
      MeetingModel.find(filter).sort({ startTime: 1 }),
    );

    res.json({
      success: true,
      message: "Meetings retrieved",
      data: {
        meetings: meetings.map((m: unknown) =>
          redactDeclineReasons(m, req.user!.userId),
        ),
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// READ — single meeting
// ─────────────────────────────────────────────────────────────────
export const getMeeting = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const meeting = await populateMeeting(MeetingModel.findById(req.params.id));
    if (!meeting) {
      res.status(404).json({ success: false, message: "Meeting not found" });
      return;
    }
    const role = req.user!.role;
    if (
      role !== "ceo" &&
      role !== "tech" &&
      !isParticipant(meeting as unknown as IMeeting, req.user!.userId)
    ) {
      res
        .status(403)
        .json({ success: false, message: "You are not part of this meeting" });
      return;
    }
    res.json({
      success: true,
      message: "Meeting retrieved",
      data: { meeting: redactDeclineReasons(meeting, req.user!.userId) },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// UPDATE — organizer only. Re-checks conflicts if time/attendees change.
// ─────────────────────────────────────────────────────────────────
export const updateMeeting = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const meeting = await MeetingModel.findById(req.params.id);
    if (!meeting) {
      res.status(404).json({ success: false, message: "Meeting not found" });
      return;
    }
    const role = req.user!.role;
    if (
      !canManageMeeting(meeting, req.user!.userId) &&
      role !== "ceo" &&
      role !== "tech"
    ) {
      res.status(403).json({
        success: false,
        message: "Only the organizer can edit this meeting",
      });
      return;
    }

    let {
      title,
      description,
      agenda,
      startTime,
      endTime,
      location,
      meetingLink,
      conferenceProvider,
      calendarEventUid,
      attendeeIds,
      reminderMinutesBefore,
      comment,
      force = false,
    } = req.body as {
      comment?: string;
      title?: string;
      description?: string;
      agenda?: string;
      startTime?: string;
      endTime?: string;
      location?: string;
      meetingLink?: string;
      conferenceProvider?: "custom" | "zoho_meeting" | "google_meet";
      calendarEventUid?: string;
      attendeeIds?: string[];
      reminderMinutesBefore?: number;
      force?: boolean;
    };

    // Sales people can't edit a lead's meeting beyond moving it: the date
    // may change (with a mandatory comment), nothing else. Everything
    // else in the body is ignored so the lead's history can't be rewritten.
    const salesLeadRestricted = role === "sales_person" && !!meeting.clientId;
    const trimmedComment = comment?.trim();
    if (salesLeadRestricted) {
      title = description = agenda = location = meetingLink = undefined;
      conferenceProvider = calendarEventUid = undefined;
      attendeeIds = undefined;
      reminderMinutesBefore = undefined;
      const wantsMove =
        (startTime &&
          new Date(startTime).getTime() !== meeting.startTime.getTime()) ||
        (endTime && new Date(endTime).getTime() !== meeting.endTime.getTime());
      if (!wantsMove) {
        res.status(400).json({
          success: false,
          message:
            "Sales can only change the date of a meeting (with a comment)",
        });
        return;
      }
      if (!trimmedComment) {
        res.status(400).json({
          success: false,
          message: "A comment explaining the date change is required",
        });
        return;
      }
    }

    // Same rule as creation, checked against what the meeting will look
    // like after this edit. Skipped when the edit touches neither field,
    // so older meetings can still be rescheduled.
    if (
      !salesLeadRestricted &&
      (location !== undefined || meetingLink !== undefined)
    ) {
      const nextLocation = location !== undefined ? location : meeting.location;
      const nextLink = meetingLink !== undefined ? meetingLink : meeting.meetingLink;
      if (isVirtualLocation(nextLocation) && !nextLink?.trim()) {
        res.status(400).json({
          success: false,
          message: VIRTUAL_MEETING_LINK_REQUIRED_MESSAGE,
        });
        return;
      }
    }

    const newStart = startTime ? new Date(startTime) : meeting.startTime;
    const newEnd = endTime ? new Date(endTime) : meeting.endTime;
    if (
      meeting.status === "postponed" &&
      meeting.postponedToMeetingId &&
      (newStart.getTime() !== meeting.startTime.getTime() ||
        newEnd.getTime() !== meeting.endTime.getTime())
    ) {
      res.status(400).json({
        success: false,
        message:
          "This meeting was postponed to a new date — edit the new meeting instead",
      });
      return;
    }
    if (newEnd <= newStart) {
      res
        .status(400)
        .json({ success: false, message: "endTime must be after startTime" });
      return;
    }

    const timeChanged =
      newStart.getTime() !== meeting.startTime.getTime() ||
      newEnd.getTime() !== meeting.endTime.getTime();
    const currentAttendeeIds = meeting.attendees.map((a) => idOf(a.userId));
    const nextAttendeeIds = attendeeIds ?? currentAttendeeIds;
    const attendeesChanged =
      JSON.stringify([...nextAttendeeIds].sort()) !==
      JSON.stringify([...currentAttendeeIds].sort());

    if (timeChanged || attendeesChanged) {
      const participantIds = [idOf(meeting.organizer), ...nextAttendeeIds];
      const conflicts = await checkConflicts(
        participantIds,
        newStart,
        newEnd,
        String(meeting._id),
      );
      if (conflicts.length > 0 && !force) {
        const suggestions = await suggestAvailableSlots(
          participantIds,
          Math.round((newEnd.getTime() - newStart.getTime()) / 60_000),
          newStart,
        );
        res.status(409).json({
          success: false,
          message: "One or more participants have a scheduling conflict",
          data: { conflicts, suggestions },
        });
        return;
      }
    }

    const newlyAdded = nextAttendeeIds.filter(
      (id) => !currentAttendeeIds.includes(id),
    );

    // What the Zoho side looked like before this edit, so a replaced or
    // dropped event can be cleaned up afterwards.
    const previousCalendar = {
      calendarEventUid: meeting.calendarEventUid,
      conferenceProvider: meeting.conferenceProvider,
    };

    if (title !== undefined) meeting.title = title;
    if (description !== undefined) meeting.description = description;
    if (agenda !== undefined) meeting.agenda = agenda;
    if (location !== undefined) meeting.location = location;
    if (meetingLink !== undefined) meeting.meetingLink = meetingLink;
    if (conferenceProvider !== undefined)
      meeting.conferenceProvider = conferenceProvider;
    if (calendarEventUid !== undefined) meeting.calendarEventUid = calendarEventUid;
    if (reminderMinutesBefore !== undefined)
      meeting.reminderMinutesBefore = reminderMinutesBefore;
    meeting.startTime = newStart;
    meeting.endTime = newEnd;

    // Giving a postponed meeting a new time brings it back onto the
    // calendar as a normal scheduled meeting.
    const wasPostponed = meeting.status === "postponed";
    if (wasPostponed && timeChanged) {
      meeting.status = "scheduled";
      meeting.postponedTo = undefined;
      meeting.postponementReason = undefined;
    }

    if (attendeeIds) {
      meeting.attendees = nextAttendeeIds.map((userId) => {
        const existing = meeting.attendees.find(
          (a) => idOf(a.userId) === userId,
        );
        return (
          existing ?? {
            userId: new mongoose.Types.ObjectId(userId),
            status: "pending" as RsvpStatus,
            invitedAt: new Date(),
          }
        );
      });
    }

    // Any material change resets RSVPs to pending for existing
    // attendees who had already responded, since the meeting they
    // agreed to may no longer be the meeting on offer — except newly
    // added attendees, who are already 'pending' by default.
    if (timeChanged) {
      meeting.attendees.forEach((a) => {
        if (!newlyAdded.includes(idOf(a.userId))) {
          a.status = "pending";
          a.respondedAt = undefined;
          a.declineReason = undefined;
        }
      });
      // External invitees answer from their email too, so a new time
      // invalidates their answers the same way.
      meeting.externalAttendees.forEach((e) => {
        e.status = "pending";
        e.respondedAt = undefined;
        e.declineReason = undefined;
      });
      meeting.reminderSent = false;
    }

    await meeting.save();

    // Keep the organizer's Zoho event (created for every meeting, with
    // or without a Zoho Meeting) in step with the edit. Awaited, because on
    // Vercel work still running after the response is cut off. Never
    // throws: Zoho being down can't fail the update.
    if (meeting.status !== "postponed") {
      await syncUpdatedMeetingToZoho(meeting, previousCalendar);
    }

    const organizerUser = await User.findById(meeting.organizer)
      .select("name email")
      .lean();
    const notifyIds = meeting.attendees.map((a) => idOf(a.userId));
    await Promise.all(
      notifyIds.map((userId) =>
        createNotification(
          userId,
          `${organizerUser?.name ?? "The organizer"} updated the meeting "${meeting.title}"`,
          "meeting_updated",
          {
            meetingId: String(meeting._id),
            title: meeting.title,
            startTime: meeting.startTime,
          },
        ),
      ),
    );

    // Email the update to everyone still on the meeting — internal
    // attendees plus any external (email-only) invitees. Fire-and-forget.
    await (async () => {
      const invitedUsers = await User.find({ _id: { $in: notifyIds } })
        .select("name email")
        .lean();
      const recipients = collapseToGroup(meeting.organizationWide, [
        ...invitedUsers
          .filter((u) => u.email)
          .map((u) => ({
            toEmail: u.email as string,
            toName: u.name,
            isExternal: false,
            // Added by this very edit: they've never been invited by
            // email, so they get a proper invitation, not an "update".
            isNew: newlyAdded.includes(String(u._id)),
            actor: { kind: "user", userId: String(u._id) } as RsvpTokenActor,
          })),
        ...meeting.externalAttendees.map((e) => ({
          toEmail: e.email,
          toName: e.name ?? e.email,
          isExternal: true,
          isNew: false,
          actor: { kind: "external", email: e.email } as RsvpTokenActor,
        })),
      ]);
      await Promise.all(
        recipients.map((r) => {
          const email = {
            toEmail: r.toEmail,
            toName: r.toName,
            meetingId: String(meeting._id),
            title: meeting.title,
            organizerName: organizerUser?.name ?? "A colleague",
            organizerEmail: organizerUser?.email,
            startTime: meeting.startTime,
            endTime: meeting.endTime,
            location: meeting.location,
            meetingLink: meeting.meetingLink,
            meetingPassword: meeting.meetingPassword,
            callType: meeting.callType,
            isExternal: r.isExternal,
          };
          if (r.isNew) {
            return sendMeetingInviteEmail({
              ...email,
              isRecurring: meeting.isRecurringInstance,
              rsvpToken: r.actor
                ? safeRsvpToken(String(meeting._id), r.actor)
                : undefined,
            });
          }
          // Everyone's answer was just cleared when the time moved, so
          // the update email asks them to answer again. For a
          // detail-only edit nobody's answer changed — no buttons.
          return sendMeetingUpdatedEmail({
            ...email,
            rsvpToken:
              timeChanged && r.actor
                ? safeRsvpToken(String(meeting._id), r.actor)
                : undefined,
          });
        }),
      );
    })().catch((err) =>
      console.error("Meeting update email batch failed:", err),
    );

    await logMeetingActivity({
      meetingId: meeting._id,
      seriesId: meeting.seriesId,
      clientId: meeting.clientId,
      actorId: req.user!.userId,
      action: timeChanged ? "meeting_rescheduled" : "meeting_updated",
      message: timeChanged
        ? `${organizerUser?.name ?? "The organizer"} ${wasPostponed ? "set a new time for the postponed meeting" : "rescheduled"} "${meeting.title}" to ${formatEatDateTime(meeting.startTime)}${trimmedComment ? ` — "${trimmedComment}"` : ""}`
        : `${organizerUser?.name ?? "The organizer"} updated "${meeting.title}"`,
      details: trimmedComment ? { comment: trimmedComment } : undefined,
    });

    const populated = await populateMeeting(MeetingModel.findById(meeting._id));
    res.json({
      success: true,
      message: "Meeting updated",
      data: { meeting: populated },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// POSTPONE — organizer only. The meeting stays on the calendar (marked
// "Postponed to <date>") instead of being deleted, and everyone tagged
// on it is notified in-app and by email.
// ─────────────────────────────────────────────────────────────────
export const postponeMeeting = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const meeting = await MeetingModel.findById(req.params.id);
    if (!meeting) {
      res.status(404).json({ success: false, message: "Meeting not found" });
      return;
    }
    const role = req.user!.role;
    if (
      !canManageMeeting(meeting, req.user!.userId) &&
      role !== "ceo" &&
      role !== "tech"
    ) {
      res.status(403).json({
        success: false,
        message: "Only the organizer can postpone this meeting",
      });
      return;
    }
    // Same rule as cancelling: a sales person moves a lead's meeting by
    // changing its date with a comment, so the lead's history stays intact.
    if (role === "sales_person" && meeting.clientId) {
      res.status(403).json({
        success: false,
        message:
          "Sales can't postpone a lead's meeting — change the date and add a comment instead",
      });
      return;
    }
    if (meeting.status !== "scheduled") {
      res.status(400).json({
        success: false,
        message: `Only scheduled meetings can be postponed (this one is ${meeting.status})`,
      });
      return;
    }

    // postponedTo = new start; postponedEnd = new end (defaults to the
    // same duration as the original). Omit both for "date TBD".
    const {
      postponedTo,
      postponedEnd,
      reason,
      force = false,
    } = req.body as {
      postponedTo?: string;
      postponedEnd?: string;
      reason?: string;
      force?: boolean;
    };

    let newDate: Date | undefined;
    let newEnd: Date | undefined;
    if (postponedTo) {
      newDate = new Date(postponedTo);
      if (Number.isNaN(newDate.getTime())) {
        res
          .status(400)
          .json({ success: false, message: "postponedTo is not a valid date" });
        return;
      }
      if (newDate.getTime() <= Date.now()) {
        res.status(400).json({
          success: false,
          message: "postponedTo must be a future date",
        });
        return;
      }
      newEnd = postponedEnd
        ? new Date(postponedEnd)
        : new Date(
            newDate.getTime() +
              (meeting.endTime.getTime() - meeting.startTime.getTime()),
          );
      if (Number.isNaN(newEnd.getTime()) || newEnd <= newDate) {
        res.status(400).json({
          success: false,
          message: "postponedEnd must be after postponedTo",
        });
        return;
      }

      // Same conflict check as creating/editing a meeting at that time.
      const participantIds = [
        idOf(meeting.organizer),
        ...meeting.attendees.map((a) => idOf(a.userId)),
      ];
      const conflicts = await checkConflicts(
        participantIds,
        newDate,
        newEnd,
        String(meeting._id),
      );
      if (conflicts.length > 0 && !force) {
        const suggestions = await suggestAvailableSlots(
          participantIds,
          Math.round((newEnd.getTime() - newDate.getTime()) / 60_000),
          newDate,
        );
        res.status(409).json({
          success: false,
          message: "One or more participants have a scheduling conflict",
          data: { conflicts, suggestions },
        });
        return;
      }
    }
    const trimmedReason = reason?.trim() || undefined;

    meeting.status = "postponed";
    meeting.postponedTo = newDate;
    meeting.postponementReason = trimmedReason;
    await meeting.save();

    // A new date was given: put the meeting on the calendar at that time
    // right away. The original stays behind as the "Postponed to <date>"
    // marker and points at the new one. Attendees get one email (the
    // postponement notice below), not a second invitation.
    let newMeeting: IMeeting | undefined;
    if (newDate && newEnd) {
      // A generated Zoho Meeting link dies with the Zoho event removed
      // below, so it isn't carried over; hand-pasted links are.
      const keepLink = meeting.conferenceProvider !== "zoho_meeting";
      newMeeting = await MeetingModel.create({
        title: meeting.title,
        description: meeting.description,
        agenda: meeting.agenda,
        organizer: meeting.organizer,
        attendees: meeting.attendees.map((a) => ({
          userId: a.userId,
          status: "pending" as RsvpStatus,
          invitedAt: new Date(),
        })),
        externalAttendees: meeting.externalAttendees,
        startTime: newDate,
        endTime: newEnd,
        location: meeting.location,
        meetingLink: keepLink ? meeting.meetingLink : undefined,
        conferenceProvider: keepLink ? meeting.conferenceProvider : undefined,
        targetDepartments: meeting.targetDepartments,
        organizationWide: meeting.organizationWide,
        reminderMinutesBefore: meeting.reminderMinutesBefore,
        clientId: meeting.clientId,
      });
      meeting.postponedToMeetingId = newMeeting._id;
      await meeting.save();
    }

    // The Zoho event no longer reflects reality; drop it. Scheduling the
    // meeting again (edit flow) creates a fresh one. Awaited — see the
    // update path above.
    await removeMeetingsFromZoho([meeting], idOf(meeting.organizer));
    if (meeting.calendarEventUid) {
      await MeetingModel.updateOne(
        { _id: meeting._id },
        { $unset: { calendarEventUid: "", calendarEventEtag: "" } },
      );
    }

    if (newMeeting) {
      await pushNewMeetingsToZoho([newMeeting], idOf(meeting.organizer));
    }

    const organizerUser = await User.findById(meeting.organizer)
      .select("name email")
      .lean();
    const newDateLabel = newDate
      ? formatEatDateTime(newDate)
      : undefined;
    const notifyIds = meeting.attendees.map((a) => idOf(a.userId));
    await Promise.all(
      notifyIds.map((userId) =>
        createNotification(
          userId,
          `${organizerUser?.name ?? "The organizer"} postponed the meeting "${meeting.title}"${
            newDateLabel ? ` to ${newDateLabel}` : ""
          }`,
          "meeting_postponed",
          {
            meetingId: String(meeting._id),
            title: meeting.title,
            postponedTo: newDate,
            reason: trimmedReason,
            newMeetingId: newMeeting ? String(newMeeting._id) : undefined,
          },
        ),
      ),
    );

    // Email everyone tagged — internal + external attendees. A failure
    // here is logged but never fails the postponement itself.
    await (async () => {
      const invitedUsers = await User.find({ _id: { $in: notifyIds } })
        .select("name email")
        .lean();
      const recipients = collapseToGroup(meeting.organizationWide, [
        ...invitedUsers
          .filter((u) => u.email)
          .map((u) => ({
            toEmail: u.email as string,
            toName: u.name,
            isExternal: false,
          })),
        ...meeting.externalAttendees.map((e) => ({
          toEmail: e.email,
          toName: e.name ?? e.email,
          isExternal: true,
        })),
      ]);
      await Promise.all(
        recipients.map((r) =>
          sendMeetingPostponedEmail({
            toEmail: r.toEmail,
            toName: r.toName,
            isExternal: r.isExternal,
            meetingId: String(meeting._id),
            title: meeting.title,
            organizerName: organizerUser?.name ?? "A colleague",
            organizerEmail: organizerUser?.email,
            startTime: meeting.startTime,
            endTime: meeting.endTime,
            postponedTo: newDate,
            reason: trimmedReason,
          }),
        ),
      );
    })().catch((err) =>
      console.error("Meeting postponement email batch failed:", err),
    );

    await logMeetingActivity({
      meetingId: meeting._id,
      seriesId: meeting.seriesId,
      clientId: meeting.clientId,
      actorId: req.user!.userId,
      action: "meeting_postponed",
      message: `${organizerUser?.name ?? "The organizer"} postponed "${meeting.title}"${
        newDateLabel ? ` to ${newDateLabel}` : ""
      }${trimmedReason ? ` — ${trimmedReason}` : ""}`,
      details: { postponedTo: newDate, reason: trimmedReason },
    });
    if (newMeeting) {
      await logMeetingActivity({
        meetingId: newMeeting._id,
        seriesId: newMeeting.seriesId,
        clientId: newMeeting.clientId,
        actorId: req.user!.userId,
        action: "meeting_created",
        message: `${organizerUser?.name ?? "The organizer"} moved "${meeting.title}" here from ${formatEatDateTime(meeting.startTime)} (postponed)`,
        details: { postponedFromMeetingId: String(meeting._id) },
      });
    }

    const populated = await populateMeeting(MeetingModel.findById(meeting._id));
    res.json({
      success: true,
      message: "Meeting postponed",
      data: {
        meeting: populated,
        newMeeting: newMeeting
          ? await populateMeeting(MeetingModel.findById(newMeeting._id))
          : undefined,
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// CANCEL — organizer only
// ─────────────────────────────────────────────────────────────────
export const cancelMeeting = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const meeting = await MeetingModel.findById(req.params.id);
    if (!meeting) {
      res.status(404).json({ success: false, message: "Meeting not found" });
      return;
    }
    const role = req.user!.role;
    if (
      !canManageMeeting(meeting, req.user!.userId) &&
      role !== "ceo" &&
      role !== "tech"
    ) {
      res.status(403).json({
        success: false,
        message: "Only the organizer can cancel this meeting",
      });
      return;
    }
    // Once a sales person has set a lead's meeting they can't remove it —
    // they reschedule it (with a comment) instead, so the lead's idle
    // time stays on record.
    if (role === "sales_person" && meeting.clientId) {
      res.status(403).json({
        success: false,
        message:
          "Sales can't cancel a lead's meeting — change the date and add a comment instead",
      });
      return;
    }

    const { reason, cancelSeries = false } = req.body as {
      reason?: string;
      cancelSeries?: boolean;
    };

    const targets =
      cancelSeries && meeting.seriesId
        ? await MeetingModel.find({
            seriesId: meeting.seriesId,
            status: "scheduled",
            startTime: { $gte: new Date() },
          })
        : [meeting];

    await Promise.all(
      targets.map((m) => {
        m.status = "cancelled";
        m.cancellationReason = reason;
        return m.save();
      }),
    );

    // Remove every cancelled meeting's event from the organizer's Zoho
    // Calendar (Zoho Meeting-backed or not). Awaited — see the update path above.
    await removeMeetingsFromZoho(targets, idOf(meeting.organizer));

    const organizerUser = await User.findById(meeting.organizer)
      .select("name email")
      .lean();
    const notifyIds = meeting.attendees.map((a) => idOf(a.userId));
    await Promise.all(
      notifyIds.map((userId) =>
        createNotification(
          userId,
          `${organizerUser?.name ?? "The organizer"} cancelled the meeting "${meeting.title}"${
            cancelSeries ? " (and its remaining occurrences)" : ""
          }`,
          "meeting_cancelled",
          { meetingId: String(meeting._id), title: meeting.title, reason },
        ),
      ),
    );

    // Cancellation emails — internal + external attendees. Fire-and-forget.
    await (async () => {
      const invitedUsers = await User.find({ _id: { $in: notifyIds } })
        .select("name email")
        .lean();
      const recipients = collapseToGroup(meeting.organizationWide, [
        ...invitedUsers
          .filter((u) => u.email)
          .map((u) => ({
            toEmail: u.email as string,
            toName: u.name,
            isExternal: false,
          })),
        ...meeting.externalAttendees.map((e) => ({
          toEmail: e.email,
          toName: e.name ?? e.email,
          isExternal: true,
        })),
      ]);
      await Promise.all(
        recipients.map((r) =>
          sendMeetingCancelledEmail({
            toEmail: r.toEmail,
            toName: r.toName,
            meetingId: String(meeting._id),
            title: meeting.title,
            organizerName: organizerUser?.name ?? "A colleague",
            organizerEmail: organizerUser?.email,
            startTime: meeting.startTime,
            endTime: meeting.endTime,
            reason,
          }),
        ),
      );
    })().catch((err) =>
      console.error("Meeting cancellation email batch failed:", err),
    );

    await Promise.all(
      targets.map((m) =>
        logMeetingActivity({
          meetingId: m._id,
          seriesId: m.seriesId,
          clientId: m.clientId,
          actorId: req.user!.userId,
          action: "meeting_cancelled",
          message: `${organizerUser?.name ?? "The organizer"} cancelled "${m.title}"${reason ? ` — ${reason}` : ""}`,
          details: { reason },
        }),
      ),
    );

    res.json({
      success: true,
      message: cancelSeries
        ? `Cancelled ${targets.length} occurrence(s)`
        : "Meeting cancelled",
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// RSVP — invited attendee responds
// ─────────────────────────────────────────────────────────────────
/**
 * An invited attendee answers from inside the app. The email Accept /
 * Decline links reach the same rules through the public
 * /api/meeting-rsvp endpoints; both go through services/meetingRsvpService
 * so they can't disagree. Declining requires a reason either way.
 */
export const respondToMeeting = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const input = parseRsvpInput(req.body, [
      "accepted",
      "declined",
      "tentative",
    ]);
    if (!input.ok) {
      res.status(input.httpStatus).json({
        success: false,
        code: input.code,
        message: input.message,
      });
      return;
    }

    const recorded = await recordRsvp(
      req.params.id,
      { kind: "user", userId: req.user!.userId },
      input.status,
      input.reason,
    );
    if (!recorded.ok) {
      res.status(recorded.httpStatus).json({
        success: false,
        code: recorded.code,
        message: recorded.message,
      });
      return;
    }

    const populated = await populateMeeting(
      MeetingModel.findById(req.params.id),
    );
    res.json({
      success: true,
      message: "Response recorded",
      data: { meeting: redactDeclineReasons(populated, req.user!.userId) },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// CRON — reminder sweep (see routes/cron.ts / middleware/cronAuth.ts
// for the external-scheduler auth pattern this follows)
// ─────────────────────────────────────────────────────────────────
export const runMeetingReminderSweep = async (): Promise<{ sent: number }> => {
  const now = new Date();
  const upcoming = await MeetingModel.find({
    status: "scheduled",
    reminderSent: false,
    startTime: { $gt: now },
  })
    .select("title startTime organizer attendees reminderMinutesBefore")
    .lean();

  const due = upcoming.filter((m) => {
    const msUntilStart = m.startTime.getTime() - now.getTime();
    return msUntilStart <= m.reminderMinutesBefore * 60_000;
  });

  let sent = 0;
  for (const meeting of due) {
    const recipientIds = [
      idOf(meeting.organizer),
      ...meeting.attendees
        .filter((a) => a.status !== "declined")
        .map((a) => idOf(a.userId)),
    ];
    await Promise.all(
      [...new Set(recipientIds)].map((userId) =>
        createNotification(
          userId,
          `Reminder: "${meeting.title}" starts at ${formatEatTime(meeting.startTime)}`,
          "meeting_reminder",
          {
            meetingId: String(meeting._id),
            title: meeting.title,
            startTime: meeting.startTime,
          },
        ),
      ),
    );
    await MeetingModel.updateOne({ _id: meeting._id }, { reminderSent: true });
    sent += 1;
  }

  return { sent };
};

// ─────────────────────────────────────────────────────────────────
// CRON — auto-complete sweep. A meeting that has ended is marked
// "completed" without anyone having to close it out by hand — this
// is what makes "Meeting Completed" show up automatically in
// activity/reporting instead of meetings just sitting in "scheduled"
// forever. Called alongside the reminder sweep (see cronController).
// ─────────────────────────────────────────────────────────────────
export const runMeetingAutoCompleteSweep = async (): Promise<{
  completed: number;
}> => {
  const now = new Date();
  const ended = await MeetingModel.find({
    status: "scheduled",
    endTime: { $lte: now },
  })
    .select("title organizer seriesId clientId")
    .lean();

  if (ended.length === 0) return { completed: 0 };

  await MeetingModel.updateMany(
    { _id: { $in: ended.map((m) => m._id) } },
    { status: "completed" },
  );

  await Promise.all(
    ended.map((m) =>
      logMeetingActivity({
        meetingId: m._id,
        seriesId: m.seriesId,
        clientId: m.clientId,
        actorId: m.organizer,
        action: "meeting_completed",
        message: `"${m.title}" completed`,
      }),
    ),
  );

  return { completed: ended.length };
};

// ─────────────────────────────────────────────────────────────────
// READ — a single meeting's automatic activity history (who did
// what, and when — the "no manual logging" audit trail from creation
// through every RSVP, edit, and cancellation).
// ─────────────────────────────────────────────────────────────────
export const getMeetingActivityHistory = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const meeting = await MeetingModel.findById(req.params.id);
    if (!meeting) {
      res.status(404).json({ success: false, message: "Meeting not found" });
      return;
    }
    const role = req.user!.role;
    if (
      role !== "ceo" &&
      role !== "tech" &&
      !isParticipant(meeting as unknown as IMeeting, req.user!.userId)
    ) {
      res
        .status(403)
        .json({ success: false, message: "You are not part of this meeting" });
      return;
    }
    const activity = await getMeetingActivity(String(meeting._id));
    res.json({
      success: true,
      message: "Activity retrieved",
      data: { activity },
    });
  } catch (err) {
    next(err);
  }
};