/**
 * Detects (and optionally repairs) rooms whose stored `currentOccupancy` /
 * `status` disagree with the residents actually assigned to them.
 *
 *   npm run reconcile-rooms            # dry run: report drift, change nothing
 *   npm run reconcile-rooms -- --apply # repair drifted rooms
 *
 * Exit code is 1 when drift is found in a dry run, so it can run from cron/CI
 * as a health check. Residents are the source of truth: active, not deleted.
 */
import { config } from "dotenv";
import * as path from "path";
import * as url from "url";

const __filename = url.fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
config({ path: path.resolve(__dirname, "../../.env.local") });

import mongoose from "mongoose";

const apply = process.argv.includes("--apply");

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set");

  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  const db = mongoose.connection.db!;
  const rooms = db.collection("rooms");
  const users = db.collection("users");

  const counts = new Map<string, number>(
    (
      await users
        .aggregate([
          {
            $match: {
              isActive: true,
              isDeleted: { $ne: true },
              roomId: { $type: "objectId" },
            },
          },
          { $group: { _id: "$roomId", count: { $sum: 1 } } },
        ])
        .toArray()
    ).map((c) => [String(c._id), c.count as number])
  );

  const all = await rooms.find({}).toArray();
  let drifted = 0;

  for (const room of all) {
    const actual = counts.get(String(room._id)) ?? 0;
    const status =
      room.status === "maintenance"
        ? room.status
        : actual >= room.capacity
          ? "occupied"
          : "available";

    if (actual === room.currentOccupancy && status === room.status) continue;

    drifted++;
    console.log(
      `${apply ? "FIXED" : "DRIFT"} ${room.building}-${room.roomNumber}: ` +
        `occupancy ${room.currentOccupancy} -> ${actual}, ` +
        `status ${room.status} -> ${status}`
    );
    if (apply) {
      await rooms.updateOne(
        { _id: room._id },
        { $set: { currentOccupancy: actual, status } }
      );
    }
  }

  console.log(
    `\n${all.length} rooms checked, ${drifted} with drift` +
      (drifted && !apply ? " (dry run; re-run with --apply to fix)" : "")
  );

  await mongoose.disconnect();
  if (drifted && !apply) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
