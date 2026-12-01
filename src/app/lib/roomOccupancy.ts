import type { ClientSession } from "mongoose";
import Room from "../api/models/Room";
import User from "../api/models/User";

type RoomRef = unknown;

function toId(ref: RoomRef): string | null {
  if (!ref) return null;
  if (typeof ref === "object" && ref !== null && "_id" in ref) {
    return String((ref as { _id: unknown })._id);
  }
  return String(ref);
}

/**
 * Number of active residents currently in a room, read straight from the
 * users. Use this (not `room.currentOccupancy`) for "is there space?" checks.
 */
export async function countActiveResidents(
  roomRef: RoomRef,
  excludeUserId?: string
): Promise<number> {
  const roomId = toId(roomRef);
  if (!roomId) return 0;
  return User.countDocuments({
    roomId,
    isActive: true,
    isDeleted: { $ne: true },
    ...(excludeUserId ? { _id: { $ne: excludeUserId } } : {}),
  });
}

/**
 * Recalculates a room's occupancy from the users actually assigned to it and
 * saves it (plus status) on the room. The user records are the single source
 * of truth, so this can never drift, is idempotent, and is safe to call after
 * any change to a user's room or active state.
 */
export async function syncRoomOccupancy(
  roomRef: RoomRef,
  session?: ClientSession
): Promise<number | null> {
  const roomId = toId(roomRef);
  if (!roomId) return null;

  const room = await Room.findById(roomId).session(session ?? null);
  if (!room) return null;

  const count = await User.countDocuments({
    roomId: room._id,
    isActive: true,
    isDeleted: { $ne: true },
  }).session(session ?? null);

  let status = room.status;
  if (status !== "maintenance") {
    status = count >= room.capacity ? "occupied" : "available";
  }

  await Room.updateOne(
    { _id: room._id },
    { $set: { currentOccupancy: count, status } },
    { session }
  );

  return count;
}

/** Sync several rooms (duplicates and empty refs are ignored). */
export async function syncRoomsOccupancy(
  roomRefs: RoomRef[],
  session?: ClientSession
): Promise<void> {
  const ids = Array.from(
    new Set(roomRefs.map(toId).filter((id): id is string => !!id))
  );
  for (const id of ids) {
    await syncRoomOccupancy(id, session);
  }
}

/** The single definition of "a resident occupying a bed". */
export const ACTIVE_RESIDENT_FILTER = {
  isActive: true,
  isDeleted: { $ne: true },
} as const;

interface RoomLike {
  _id: unknown;
  capacity: number;
  status?: string;
  currentOccupancy?: number;
}

/**
 * Returns plain room objects whose `currentOccupancy` and `status` come from
 * the actual residents at read time (one grouped query for all rooms). This is
 * what the UI should display, so the stored counter can never show a wrong
 * number even if some write path forgets to update it.
 */
export async function withLiveOccupancy<T extends RoomLike>(
  rooms: T[]
): Promise<T[]> {
  if (rooms.length === 0) return [];

  const counts = await User.aggregate([
    {
      $match: {
        ...ACTIVE_RESIDENT_FILTER,
        roomId: { $in: rooms.map((r) => r._id) },
      },
    },
    { $group: { _id: "$roomId", count: { $sum: 1 } } },
  ]);
  const byRoom = new Map<string, number>(
    counts.map((c: { _id: unknown; count: number }) => [String(c._id), c.count])
  );

  return rooms.map((room) => {
    const count = byRoom.get(String(room._id)) ?? 0;
    return {
      ...room,
      currentOccupancy: count,
      status:
        room.status === "maintenance"
          ? room.status
          : count >= room.capacity
            ? "occupied"
            : "available",
    };
  });
}
