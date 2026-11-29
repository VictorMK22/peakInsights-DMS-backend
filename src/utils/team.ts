import { User } from "../models/User";
import { SupervisorMapping } from "../models/SupervisorMapping";

/**
 * A person's "team members": the people they supervise, plus — if they have a
 * supervisor — that supervisor and their peers under the same supervisor.
 * Only active users, never the person themselves. Both the supervisor mapping
 * and the supervisorId on the user are honoured, since either may be the one
 * that's populated.
 */
export const getTeamMembers = async (userId: string) => {
  const me = await User.findById(userId).select("supervisorId").lean();

  const [mappings, reports] = await Promise.all([
    SupervisorMapping.find({ supervisorId: userId, status: "active" })
      .select("subordinateId")
      .lean(),
    User.find({ supervisorId: userId }).select("_id").lean(),
  ]);

  const ids = new Set<string>();
  mappings.forEach((m) => ids.add(String(m.subordinateId)));
  reports.forEach((u) => ids.add(String(u._id)));

  if (me?.supervisorId) {
    const supervisorId = String(me.supervisorId);
    ids.add(supervisorId);
    const peers = await User.find({ supervisorId }).select("_id").lean();
    peers.forEach((u) => ids.add(String(u._id)));
  }
  ids.delete(String(userId));
  if (ids.size === 0) return [];

  return User.find({ _id: { $in: [...ids] }, isActive: true })
    .select("name email role department")
    .sort({ name: 1 })
    .lean();
};

// ─────────────────────────────────────────────────────────────────
// Org teams (CEO): every role group and department in the system.
// A person's "team members" above only follows supervisor links, which leaves
// the CEO — who sits above everyone and supervises no one directly — with an
// empty list. The CEO belongs to every team, so these let them pick any of
// them (Sales, Accountants, a department…) when emailing or inviting.
// ─────────────────────────────────────────────────────────────────
const ROLE_TEAMS: { role: string; label: string }[] = [
  { role: "sales_person", label: "Sales team" },
  { role: "accountant", label: "Accountants team" },
  { role: "tech", label: "Tech / ICT team" },
  { role: "supervisor", label: "Supervisors" },
];

export interface OrgTeam {
  /** `role:<role>` or `dept:<department name>` */
  key: string;
  label: string;
  kind: "role" | "department";
  members: {
    _id: string;
    name: string;
    email?: string;
    role?: string;
    department?: string;
  }[];
}

/** All teams that have at least one active member (never including `exceptUserId`). */
export const listOrgTeams = async (exceptUserId: string): Promise<OrgTeam[]> => {
  const users = await User.find({
    isActive: true,
    _id: { $ne: exceptUserId },
    email: { $exists: true, $ne: "" },
  })
    .select("name email role department")
    .sort({ name: 1 })
    .lean();

  const shape = (u: (typeof users)[number]) => ({
    _id: String(u._id),
    name: u.name,
    email: u.email,
    role: u.role,
    department: u.department,
  });

  const teams: OrgTeam[] = [];
  for (const { role, label } of ROLE_TEAMS) {
    const members = users.filter((u) => u.role === role).map(shape);
    if (members.length) teams.push({ key: `role:${role}`, label, kind: "role", members });
  }

  const byDept = new Map<string, ReturnType<typeof shape>[]>();
  for (const u of users) {
    const d = u.department?.trim();
    if (!d) continue;
    const list = byDept.get(d) ?? [];
    list.push(shape(u));
    byDept.set(d, list);
  }
  [...byDept.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .forEach(([name, members]) =>
      teams.push({ key: `dept:${name}`, label: `${name} department`, kind: "department", members }),
    );

  return teams;
};

/** Distinct active users across the given team keys, never including `exceptUserId`. */
export const getUsersForTeamKeys = async (
  keys: string[],
  exceptUserId: string,
) => {
  const teams = await listOrgTeams(exceptUserId);
  const wanted = new Set(keys);
  const seen = new Map<string, OrgTeam["members"][number]>();
  for (const t of teams) {
    if (!wanted.has(t.key)) continue;
    t.members.forEach((m) => seen.set(m._id, m));
  }
  return [...seen.values()];
};