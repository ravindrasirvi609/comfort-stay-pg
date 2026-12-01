/**
 * Builds Stay records for residents from data that already exists:
 *   - every archive record      -> one completed stay
 *   - every currently active user -> one running stay
 * Residents that already have stay records are left alone, so it is safe to
 * re-run.
 *
 *   npm run backfill-stays            # dry run: show what would be created
 *   npm run backfill-stays -- --apply # create the records
 *
 * Limit: archive records were deleted on reactivation until recently, so
 * stays that ended before that cannot be reconstructed from the database.
 */
import { config } from "dotenv";
import * as path from "path";
import * as url from "url";

const __filename = url.fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
config({ path: path.resolve(__dirname, "../../.env.local") });

import mongoose from "mongoose";

const apply = process.argv.includes("--apply");
const fmt = (d?: Date | null) => (d ? new Date(d).toISOString().slice(0, 10) : "-");

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  const db = mongoose.connection.db!;
  const users = db.collection("users");
  const archives = db.collection("userarchives");
  const stays = db.collection("stays");

  if (apply) {
    await stays.createIndex({ userId: 1, moveInDate: -1 });
    await stays.createIndex(
      { userId: 1 },
      {
        unique: true,
        name: "one_current_stay_per_user",
        partialFilterExpression: { isCurrent: true },
      }
    );
  }

  const allUsers = await users
    .find({ role: { $ne: "admin" } })
    .project({
      name: 1, email: 1, isActive: 1, isDeleted: 1,
      moveInDate: 1, createdAt: 1, roomId: 1, bedNumber: 1,
    })
    .toArray();
  const byEmail = new Map(allUsers.map((u) => [String(u.email).toLowerCase(), u]));

  const planned: Record<string, unknown>[] = [];
  const log: string[] = [];

  // Completed stays from archives
  for (const a of await archives.find({}).toArray()) {
    const u = (a.userId && allUsers.find((x) => String(x._id) === String(a.userId))) ||
      byEmail.get(String(a.email).toLowerCase());
    const userId = u?._id ?? a.userId;
    if (!userId || !a.moveOutDate) continue;
    const moveIn = a.moveInDate ?? u?.createdAt;
    if (!moveIn) continue;
    planned.push({
      userId, name: a.name, email: a.email,
      moveInDate: new Date(moveIn), moveOutDate: new Date(a.moveOutDate),
      isCurrent: false, roomId: a.roomId, bedNumber: a.bedNumber,
      roomHistory: a.roomId
        ? [{ roomId: a.roomId, bedNumber: a.bedNumber, from: new Date(moveIn), to: new Date(a.moveOutDate) }]
        : [],
      entryType: "backfill", exitReason: a.archiveReason,
    });
  }

  // Running stays for active residents
  for (const u of allUsers) {
    if (!u.isActive || u.isDeleted || !u.moveInDate) continue;
    planned.push({
      userId: u._id, name: u.name, email: u.email,
      moveInDate: new Date(u.moveInDate), moveOutDate: null,
      isCurrent: true, roomId: u.roomId, bedNumber: u.bedNumber,
      roomHistory: u.roomId
        ? [{ roomId: u.roomId, bedNumber: u.bedNumber, from: new Date(u.moveInDate) }]
        : [],
      entryType: "backfill",
    });
  }

  // Skip anything already present (same resident + same move-in date)
  let created = 0, skipped = 0;
  for (const s of planned) {
    const exists = await stays.findOne({
      userId: s.userId, moveInDate: s.moveInDate,
    });
    if (exists) { skipped++; continue; }
    log.push(
      `${s.isCurrent ? "CURRENT  " : "COMPLETED"} ${String(s.name).padEnd(32)} ` +
      `${fmt(s.moveInDate as Date)} -> ${fmt(s.moveOutDate as Date | null)}`
    );
    created++;
    if (apply) {
      await stays.insertOne({ ...s, createdAt: new Date(), updatedAt: new Date() });
    }
  }

  log.slice(0, 15).forEach((l) => console.log(l));
  if (log.length > 15) console.log(`... and ${log.length - 15} more`);
  console.log(
    `\n${apply ? "Created" : "Would create"} ${created} stay record(s); ` +
    `${skipped} already existed.` + (apply ? "" : " (dry run; re-run with --apply)")
  );
  await mongoose.disconnect();
}

main().catch((e) => { console.error(e); process.exit(2); });
