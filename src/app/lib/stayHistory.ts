import type { ClientSession } from "mongoose";
import Stay from "../api/models/Stay";
import AuditLog from "../api/models/AuditLog";
import User from "../api/models/User";

export interface Actor {
  _id?: string;
  name?: string;
  role?: string;
}

type Ref = unknown;

function toId(ref: Ref): string | null {
  if (!ref) return null;
  if (typeof ref === "object" && ref !== null && "_id" in ref) {
    return String((ref as { _id: unknown })._id);
  }
  return String(ref);
}

/** Append an entry to the audit log. Never throws: logging must not break the action. */
export async function logAudit(entry: {
  action: string;
  entity: "User" | "Payment" | "Stay" | "Room";
  entityId?: Ref;
  userId?: Ref;
  actor?: Actor;
  before?: unknown;
  after?: unknown;
  note?: string;
}): Promise<void> {
  try {
    await AuditLog.create({
      action: entry.action,
      entity: entry.entity,
      entityId: toId(entry.entityId) ?? undefined,
      userId: toId(entry.userId) ?? undefined,
      actor: entry.actor,
      before: entry.before,
      after: entry.after,
      note: entry.note,
    });
  } catch (error) {
    console.error("Audit log write failed:", error);
  }
}

/**
 * Begin a new stay for a resident. If a stay is already running it is
 * returned unchanged, so repeated calls can never create overlapping stays.
 */
export async function startStay(opts: {
  userId: Ref;
  roomId?: Ref;
  bedNumber?: number | null;
  moveInDate?: Date | string | null;
  entryType: "new-registration" | "returning" | "admin-edit" | "backfill";
  actor?: Actor;
  session?: ClientSession;
}) {
  const userId = toId(opts.userId);
  if (!userId) return null;

  const existing = await Stay.findOne({ userId, isCurrent: true }).session(
    opts.session ?? null
  );
  if (existing) return existing;

  const user = await User.findById(userId)
    .select("name email")
    .session(opts.session ?? null);
  const moveInDate = opts.moveInDate ? new Date(opts.moveInDate) : new Date();
  const roomId = toId(opts.roomId);

  const [stay] = await Stay.create(
    [
      {
        userId,
        name: user?.name,
        email: user?.email,
        moveInDate,
        isCurrent: true,
        roomId: roomId ?? undefined,
        bedNumber: opts.bedNumber ?? undefined,
        roomHistory: roomId
          ? [{ roomId, bedNumber: opts.bedNumber ?? undefined, from: moveInDate }]
          : [],
        entryType: opts.entryType,
        createdBy: opts.actor
          ? { _id: opts.actor._id, name: opts.actor.name }
          : undefined,
      },
    ],
    { session: opts.session }
  );
  return stay;
}

/** End the running stay (if any) with a move-out date and reason. */
export async function endStay(opts: {
  userId: Ref;
  moveOutDate?: Date | string | null;
  reason?: string;
  actor?: Actor;
  session?: ClientSession;
}) {
  const userId = toId(opts.userId);
  if (!userId) return null;

  const stay = await Stay.findOne({ userId, isCurrent: true }).session(
    opts.session ?? null
  );
  if (!stay) return null;

  const moveOutDate = opts.moveOutDate ? new Date(opts.moveOutDate) : new Date();
  stay.moveOutDate = moveOutDate;
  stay.isCurrent = false;
  stay.exitReason = opts.reason;
  if (opts.actor) stay.endedBy = { _id: opts.actor._id, name: opts.actor.name };

  const open = stay.roomHistory?.find(
    (r: { to?: Date | null }) => !r.to
  );
  if (open) open.to = moveOutDate;

  await stay.save({ session: opts.session });
  return stay;
}

/** Record that the resident moved to another room/bed during the running stay. */
export async function recordRoomChange(opts: {
  userId: Ref;
  newRoomId: Ref;
  newBedNumber?: number | null;
  reason?: string;
  session?: ClientSession;
}) {
  const userId = toId(opts.userId);
  const newRoomId = toId(opts.newRoomId);
  if (!userId || !newRoomId) return null;

  const stay = await Stay.findOne({ userId, isCurrent: true }).session(
    opts.session ?? null
  );
  if (!stay) return null;

  const now = new Date();
  const open = stay.roomHistory?.find((r: { to?: Date | null }) => !r.to);
  if (open) open.to = now;
  stay.roomHistory.push({
    roomId: newRoomId,
    bedNumber: opts.newBedNumber ?? undefined,
    from: now,
    reason: opts.reason,
  });
  await stay.save({ session: opts.session });
  return stay;
}

/** Correct the move-in date of the running stay (e.g. an admin edit). */
export async function updateCurrentStayMoveIn(
  userId: Ref,
  moveInDate: Date | string
) {
  const id = toId(userId);
  if (!id) return null;
  const stay = await Stay.findOne({ userId: id, isCurrent: true });
  if (!stay) return null;
  stay.moveInDate = new Date(moveInDate);
  await stay.save();
  return stay;
}
