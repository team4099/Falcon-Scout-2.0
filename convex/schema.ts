import { defineSchema, defineTable } from "convex/server";
import { authTables } from "@convex-dev/auth/server";
import { v } from "convex/values";

const fieldTypeValidator = v.union(
  v.literal("text"),
  v.literal("number"),
  v.literal("checkbox"),
  v.literal("select"),
  v.literal("radio"),   // multiple choice — `options` are the answers
  v.literal("counter"),
  v.literal("textarea"),
  v.literal("teamNumber"),
  v.literal("rating"),
  v.literal("photo")
);

// What a form looks like to whoever reads a report filed with it. Shared by the
// live template and the per-event frozen copies (formTemplateSnapshots).
const templateFormat = {
  name: v.string(),
  description: v.optional(v.string()),
  // "default" = match scouting (all field types, auto team# pinned at top)
  // "super"   = note scout (shown as "Note Scout"; value kept from the old name)
  // "pit"     = pit scouting (all field types, team# pinned, no match number)
  // "spy"     = spying (unassigned, no team# required, tagged with a playoff alliance)
  // optional for backwards compat with existing records
  formType: v.optional(v.union(v.literal("default"), v.literal("super"), v.literal("pit"), v.literal("spy"))),
  fields: v.array(v.object({
    id: v.string(),
    type: fieldTypeValidator,
    label: v.string(),
    required: v.boolean(),
    options: v.optional(v.array(v.string())),
    section: v.optional(v.string()),
    // Dashboard rankings: offer this field as an (off-by-default) column.
    showInRankings: v.optional(v.boolean()),
    // Help text shown under the label on the scouting form.
    description: v.optional(v.string()),
  })),
};

export default defineSchema({
  ...authTables,

  // Non-@team4099.com accounts may sign in with Google, but hold no data access
  // until an admin flips their row to "approved" (see convex/guests.ts and
  // adminAuth.ts's isCallerApproved). Keyed by lowercased email so approval
  // survives the user row being recreated.
  // The TBA read key, entered by an admin in Settings. Write-only from the
  // client's point of view: no query returns `key` (tba.hasKey returns a
  // boolean); only the tba.fetchTba action reads it, server-side. Single row.
  tbaConfig: defineTable({
    key: v.string(),
    updatedAt: v.number(),
  }),

  guestAccess: defineTable({
    email: v.string(),
    name: v.optional(v.string()),
    message: v.optional(v.string()),
    // FRC team the guest is from. Optional: rows from before this field, and
    // cached clients that don't send it, stay valid. Admins can fill it in.
    teamNumber: v.optional(v.number()),
    status: v.union(v.literal("pending"), v.literal("approved"), v.literal("denied")),
    requestedAt: v.number(),
    decidedAt: v.optional(v.number()),
    decidedBy: v.optional(v.id("users")),
  })
    .index("by_email", ["email"])
    .index("by_status", ["status"]),

  formTemplates: defineTable({
    ...templateFormat,
    isActive: v.boolean(),
    // Coins paid to the scout for each accepted submission of this form.
    // Optional: templates created before this field pay DEFAULT_SCOUT_REWARD.
    coinReward: v.optional(v.number()),
    // Position in the Form Builder sidebar (forms.reorderTemplates). Optional:
    // a form nobody has dragged yet sorts after the placed ones.
    sortOrder: v.optional(v.number()),
  }),

  // A form as it stood when an event was scouted with it. Written the moment a
  // form with reports at that event is about to be changed or deleted (see
  // freezeEvents in forms.ts), and never updated: that event's reports keep
  // reading against this copy. An event with no row here still matches the
  // live form. templateId may point at a template that has since been deleted.
  formTemplateSnapshots: defineTable({
    templateId: v.id("formTemplates"),
    eventKey: v.string(),
    ...templateFormat,
  })
    .index("by_event", ["eventKey"])
    .index("by_template_event", ["templateId", "eventKey"]),

  formSubmissions: defineTable({
    templateId: v.id("formTemplates"),
    eventKey: v.string(),
    matchNumber: v.number(),
    // Qualification vs elimination. Optional because rows written before this
    // field existed have no value. Treat undefined as "unknown", not as "qm".
    compLevel: v.optional(v.union(v.literal("qm"), v.literal("elim"))),
    teamNumber: v.number(),
    scoutId: v.optional(v.id("users")),
    data: v.string(), // JSON stringified response map
    syncedAt: v.number(),
    offlineId: v.optional(v.string()), // idempotency key from offline queue
  })
    .index("by_event_team", ["eventKey", "teamNumber"])
    .index("by_offline_id", ["offlineId"])
    // Which events a form has reports at (forms.ts eventsWithReports).
    .index("by_template_event", ["templateId", "eventKey"])
    // Used to tell a scout's first submission for a match apart from a repeat,
    // so only the first one pays out. See awardOncePerMatch in forms.ts.
    .index("by_scout_event_match", ["scoutId", "eventKey", "matchNumber"])
    // Delta sync: rows newer than a client's cursor (forms.submissionsSince).
    .index("by_event_synced", ["eventKey", "syncedAt"]),

  // Every formSubmissions row ever deleted, so delta-synced clients can drop
  // rows deleted after their cursor (forms.submissionsSince). Distinct from
  // submissionTombstones, which carry coin/assignment semantics and are never
  // read for sync. Written by deleteSubmissionRow in forms.ts.
  submissionDeletions: defineTable({
    eventKey: v.string(),
    submissionId: v.string(),
    deletedAt: v.number(),
  }).index("by_event_deleted", ["eventKey", "deletedAt"]),

  // What an admin-deleted match/pit submission was for. The scout did the work,
  // so the assignment stays ticked off in My Assignments and re-submitting it
  // doesn't pay a second time. A scout deleting their own form leaves no row
  // here — that reopens the assignment and claws the coins back instead.
  submissionTombstones: defineTable({
    scoutId: v.id("users"),
    eventKey: v.string(),
    templateId: v.id("formTemplates"),
    formType: v.string(), // "default" | "pit"
    matchNumber: v.number(),
    compLevel: v.optional(v.union(v.literal("qm"), v.literal("elim"))),
    teamNumber: v.number(),
  })
    .index("by_scout_event", ["scoutId", "eventKey"])
    .index("by_event_team", ["eventKey", "teamNumber"]),

  // Kanban boards
  kanbanBoards: defineTable({
    name: v.string(),
    type: v.union(v.literal("personal"), v.literal("central")),
    ownerId: v.optional(v.id("users")), // only set for personal boards
    eventKey: v.string(),
    columns: v.array(v.object({
      id: v.string(),
      title: v.string(),
      color: v.optional(v.string()),
    })),
  })
    .index("by_type_event", ["type", "eventKey"])
    .index("by_owner", ["ownerId"]),

  kanbanCards: defineTable({
    boardId: v.id("kanbanBoards"),
    columnId: v.string(),
    teamNumber: v.number(),
    eventKey: v.string(),
    notes: v.optional(v.string()),
    position: v.number(),
  })
    .index("by_board", ["boardId"])
    .index("by_board_column", ["boardId", "columnId"])
    .index("by_event_team", ["eventKey", "teamNumber"]),

  // Global event selection
  eventSettings: defineTable({
    key: v.string(), // "current_event", or "event:<eventKey>" for every event ever set
    eventKey: v.string(),
    eventName: v.string(),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  // Cached event team rosters — populated by the frontend when TBA data is
  // fetched, used by the backend to validate team numbers on form submission.
  eventTeamRosters: defineTable({
    eventKey: v.string(),
    teamNumbers: v.array(v.number()),
    updatedAt: v.number(),
  }).index("by_event", ["eventKey"]),

  // Admin-entered qual match count, used to build the scheduling grid before
  // TBA publishes the real schedule (which often lands only hours before the
  // event starts). Assignments key on match number, so once TBA does publish,
  // the real matches simply take over the grid and everything already
  // assigned resolves against them — nothing is migrated.
  eventMatchPlans: defineTable({
    eventKey:       v.string(),
    qualMatchCount: v.number(),
    // Matches a scout group covers before rotating out (default 5). Applies
    // whether or not TBA has published, so a row can exist with a 0 count.
    matchesPerRotation: v.optional(v.number()),
    // Scouts watching each robot (default 1). Slots past 0 live on
    // matchAssignments.slot.
    scoutsPerTeam:  v.optional(v.number()),
    updatedAt:      v.number(),
  }).index("by_event", ["eventKey"]),

  // Compact qual schedule, one doc per event. Written only by the internal
  // matchSchedule.upsertFromTba, which tba.fetchTba calls with TBA's own
  // response, so no client can write it. `t` is TBA's scheduled `time` (unix
  // seconds), not predicted_time, which changes constantly.
  eventMatchSchedules: defineTable({
    eventKey: v.string(),
    matches: v.array(v.object({
      m:    v.number(),                 // qual match number
      t:    v.optional(v.number()),     // scheduled start, unix seconds
      red:  v.array(v.number()),        // 3 team numbers
      blue: v.array(v.number()),        // 3 team numbers
    })),
    updatedAt: v.number(),
  }).index("by_event", ["eventKey"]),

  // Per-match scouting slots — 6 positions per match (red1-3, blue1-3)
  matchAssignments: defineTable({
    eventKey: v.string(),
    matchNumber: v.number(),
    matchLabel: v.string(), // e.g. "Q42", "SF1M2"
    position: v.union(
      v.literal("red1"), v.literal("red2"), v.literal("red3"),
      v.literal("blue1"), v.literal("blue2"), v.literal("blue3")
    ),
    scoutId: v.id("users"),
    // Which scout on this robot (0-based) when an event runs more than one
    // scout per team. Missing = 0, so pre-existing rows and old clients work.
    slot: v.optional(v.number()),
  })
    .index("by_event", ["eventKey"])
    .index("by_event_match", ["eventKey", "matchNumber"])
    .index("by_scout_event", ["scoutId", "eventKey"]),

  // Pit rotation ranges — scouts assigned to pit duty for a span of matches
  pitRotations: defineTable({
    eventKey: v.string(),
    label: v.optional(v.string()),   // e.g. "Morning shift"
    // Qual rotation: both required. Elims rotation: both omitted.
    startMatch: v.optional(v.number()),
    endMatch: v.optional(v.number()),
    // When true, this row represents the single elims pit rotation and
    // startMatch/endMatch are ignored (it covers all playoff matches).
    isElims: v.optional(v.boolean()),
    scoutIds: v.array(v.id("users")),
    // Per-rotation drive team — always a subset of scoutIds. Distinct from the
    // team-wide driveTeamMembers table (which drives auto-generation): the
    // people actually driving can differ from one rotation to the next, so the
    // roster is recorded on the rotation itself. Optional for rows written
    // before the field existed — treat undefined as "none flagged".
    driveTeamScoutIds: v.optional(v.array(v.id("users"))),
  })
    .index("by_event", ["eventKey"]),

  // A scout reporting for a pit-duty shift. Pit duty produces no form
  // submission, so there is nothing else to tell a finished shift from an
  // upcoming one — this row is the whole record. One row per scout per
  // rotation; reporting twice is a no-op.
  pitDutyCheckIns: defineTable({
    scoutId:    v.id("users"),
    eventKey:   v.string(),
    rotationId: v.id("pitRotations"),
    reportedAt: v.number(),
  })
    .index("by_scout_event", ["scoutId", "eventKey"])
    .index("by_scout_rotation", ["scoutId", "rotationId"])
    .index("by_event_rotation", ["eventKey", "rotationId"]),

  // Scout self-reported scheduling preferences (shown when no schedule assigned)
  scoutPreferences: defineTable({
    scoutId:             v.id("users"),
    eventKey:            v.string(),
    preferredPartners:   v.array(v.id("users")),
    wantsMoreMatches:    v.boolean(),
    wantsPitRotation:    v.boolean(),
    wantsPitScouting:    v.optional(v.boolean()), // pre-competition pit scouting
    updatedAt:           v.number(),
  })
    .index("by_scout_event", ["scoutId", "eventKey"])
    .index("by_event",       ["eventKey"]),
  // Admin-set schedule exclusions — scouts permanently excluded from
  // auto-generated schedules for a given event.
  scheduleExclusions: defineTable({
    eventKey: v.string(),
    excludedScoutIds: v.array(v.id("users")),
    updatedAt: v.number(),
  }).index("by_event", ["eventKey"]),

  // Pre-competition pit scouting teams — groups of scouts assigned to
  // scout specific teams' pits before quals start.
  pitScoutingTeams: defineTable({
    eventKey:   v.string(),
    teamNumber: v.number(),            // FRC team number from TBA
    scoutIds:   v.array(v.id("users")),
  })
    .index("by_event", ["eventKey"])
    .index("by_event_team", ["eventKey", "teamNumber"]),

  // ── FalconBet ──────────────────────────────────────────────────────────────

  // Betting markets — one per "question" users can bet on
  bettingMarkets: defineTable({
    eventKey:    v.string(),
    title:       v.string(),
    description: v.optional(v.string()),
    // Only match_winner is created (red or blue alliance wins).
    type: v.literal("match_winner"),
    // Match context
    matchNumber:  v.optional(v.number()),
    // Outcome options: exactly two, "red" and "blue".
    options: v.array(v.object({
      id:       v.string(),   // "red" | "blue"
      label:    v.string(),
      // Statbotics win probability, 1-99, summing to 100 across options.
      // This is what fixes the payout multiplier (100 / winProb) at bet time.
      winProb:  v.number(),
    })),
    // Lifecycle
    status: v.union(
      v.literal("open"),      // accepting bets
      v.literal("locked"),    // no new bets (match imminent)
      v.literal("resolved"),  // outcome known, payouts issued
      v.literal("cancelled"), // voided — all bets refunded
    ),
    resolvedOptionId: v.optional(v.string()),
    createdAt:        v.number(),
    resolvedAt:       v.optional(v.number()),
    createdBy:        v.optional(v.id("users")),
  })
    .index("by_event",       ["eventKey"])
    .index("by_event_match", ["eventKey", "matchNumber"])
    .index("by_status",      ["status"]),

  // The per-event betting sync chain (bettingSync.ts). One row per event:
  // jobId is the pending `tick` scheduled function (absent when the chain is
  // stopped), runAt its wake time, failures the consecutive TBA fetch failures,
  // lastOddsAt when Statbotics odds were last refreshed. Optional fields and a
  // new table only, so cached clients are unaffected.
  bettingSyncJobs: defineTable({
    eventKey:   v.string(),
    jobId:      v.optional(v.id("_scheduled_functions")),
    runAt:      v.optional(v.number()),
    failures:   v.optional(v.number()),
    lastOddsAt: v.optional(v.number()),
  }).index("by_event", ["eventKey"]),

  // Individual bets placed by users. One per user per market, enforced in
  // placeBet via the by_market_user index — a bet cannot be raised or retracted.
  bets: defineTable({
    marketId: v.id("bettingMarkets"),
    userId:   v.id("users"),
    optionId: v.string(),
    amount:   v.number(),
    eventKey: v.string(),
    placedAt: v.number(),
    // Payout multiplier, fixed at placement from the market's win probability.
    multiplier: v.number(),
    payout:   v.optional(v.number()),  // set on resolution
    settled:  v.optional(v.boolean()),
  })
    .index("by_market",      ["marketId"])
    .index("by_market_user", ["marketId", "userId"])
    .index("by_user_event",  ["userId", "eventKey"])
    .index("by_user",        ["userId"]),

  // Per-user per-event coin balance
  userBalances: defineTable({
    userId:         v.id("users"),
    eventKey:       v.string(),
    balance:        v.number(),
    totalWon:       v.number(),
    totalLost:      v.number(),
    totalBet:       v.number(),
    totalBegs:      v.number(), // leaderboard of shame
    // Coins earned by scouting (as opposed to won gambling). Optional because
    // rows predate the payout; treat undefined as 0.
    totalEarned:    v.optional(v.number()),
    lastBegAt:      v.optional(v.number()), // server-enforced beg cooldown
    // Coins won by begging. Optional: older rows predate it (each beg was 1 coin).
    totalBegCoins:  v.optional(v.number()),
    // Begs attempted inside the cooldown since the last paid one (3rd+ gets robbed).
    begStrikes:     v.optional(v.number()),
    totalPenalties: v.optional(v.number()), // coins lost for skipping markets
  })
    .index("by_user_event", ["userId", "eventKey"]),

  // Per-user, per-event money ledger. One row per balance-affecting event —
  // scouting rewards, pit duty, begging, and every bet placed/won/refunded —
  // so a scout can see exactly where every coin came from, not just lifetime
  // totals on `userBalances`. Forward-only: added when this table was
  // introduced, not backfilled from prior activity.
  coinTransactions: defineTable({
    userId:   v.id("users"),
    eventKey: v.string(),
    type: v.union(
      v.literal("scouting_reward"),
      v.literal("scouting_revoked"),
      v.literal("pit_duty_reward"),
      v.literal("pit_duty_revoked"),
      v.literal("admin_award"),
      v.literal("beg"),
      v.literal("bet_placed"),
      v.literal("bet_won"),
      v.literal("bet_refunded"),
    ),
    amount:       v.number(), // signed: positive = gained, negative = spent
    balanceAfter: v.number(),
    note:         v.optional(v.string()),   // e.g. market title, form template name
    relatedId:    v.optional(v.string()),   // marketId / submissionId / rotationId
    // What a scouting reward was FOR ("match:qm:12", "pit:254") — outlives the
    // submission, so no delete or roster change can make the work pay twice.
    // Optional: rows from before it existed fall back to the submission checks.
    rewardKey:    v.optional(v.string()),
    createdAt:    v.number(),
  })
    .index("by_user_event", ["userId", "eventKey"])
    .index("by_related", ["relatedId"])
    .index("by_event_reward", ["eventKey", "rewardKey"]),

  // ── Temporary admin grants ────────────────────────────────────────────────
  // Lets an inherent admin (see ADMIN_EMAILS in convex/adminAuth.ts) hand a
  // scout time-boxed admin privileges. One row per user; re-granting patches
  // expiresAt rather than inserting a duplicate.
  temporaryAdminGrants: defineTable({
    userId:     v.id("users"),
    grantedBy:  v.id("users"),
    expiresAt:  v.number(),
  })
    .index("by_user", ["userId"]),

  // ── Drive team tag ────────────────────────────────────────────────────────
  // Admin-assigned, team-wide (not per-event): a drive team member is
  // excluded from match-scouting auto-generation entirely and placed on
  // every auto-generated qual pit-rotation window instead. One row per
  // tagged user.
  driveTeamMembers: defineTable({
    userId: v.id("users"),
  })
    .index("by_user", ["userId"]),

  // ── Admin status label ───────────────────────────────────────────────────
  // Free-text label admins can set to override the default admin-status
  // wording shown in Manage Scouts (e.g. "Permanent team lead — always has
  // admin access"). Seeded to "Temporary Admin" the first time a fresh
  // temporary grant is created; editable after that.
  adminLabels: defineTable({
    userId: v.id("users"),
    label:  v.string(),
  })
    .index("by_user", ["userId"]),

  // ── Deactivated users (soft delete) ──────────────────────────────────────
  // Admin-set: hides a user from Manage Scouts and every scout-picking
  // process (schedule generation, pit assignment, etc. all source scouts
  // from users.listUsers, which filters these out) without deleting their
  // account or historical data. Cleared automatically the next time the user
  // signs back in (see users.reactivateSelf, called from App.tsx on auth).
  deactivatedUsers: defineTable({
    userId:        v.id("users"),
    deactivatedAt: v.number(),
    deactivatedBy: v.id("users"),
  })
    .index("by_user", ["userId"]),

  // Admin-set label shown in place of a scout's name (scheduling, lists,
  // FalconBet) so scouts who share a first name can be told apart. A separate
  // table rather than a `users` field: authTables owns that row. No row = no
  // nickname. Additive, so cached clients just keep showing the real name.
  scoutNicknames: defineTable({
    userId:   v.id("users"),
    nickname: v.string(),
  })
    .index("by_user", ["userId"]),

  // Who is attending each event (see convex/roster.ts). Scheduling and the
  // Manage Scouts "Event Roster" draw only from this; everyone else with
  // access sits in "Not on roster". users.listUsers stamps `onRoster`.
  eventRoster: defineTable({
    eventKey: v.string(),
    userId:   v.id("users"),
    addedAt:  v.number(),
    addedBy:  v.id("users"),
  })
    .index("by_event", ["eventKey"])
    .index("by_event_user", ["eventKey", "userId"])
    .index("by_user", ["userId"]),
});
