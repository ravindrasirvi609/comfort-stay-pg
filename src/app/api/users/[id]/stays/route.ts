import { NextRequest, NextResponse } from "next/server";
import { connectToDatabase } from "@/app/lib/db";
import { isAuthenticated, isAdmin } from "@/app/lib/auth";
import Stay from "@/app/api/models/Stay";
import AuditLog from "@/app/api/models/AuditLog";
import Room from "@/app/api/models/Room";

const DAY = 24 * 60 * 60 * 1000;

// A resident's full stay history (every move-in/move-out) plus, for admins,
// the audit trail of changes made to them.
export async function GET(
  _request: NextRequest,
  props: { params: Promise<{ id: string }> }
) {
  const params = await props.params;
  try {
    const { isAuth, user } = await isAuthenticated();
    if (!isAuth || !user) {
      return NextResponse.json(
        { success: false, message: "Not authenticated" },
        { status: 401 }
      );
    }
    if (user._id !== params.id && !isAdmin(user)) {
      return NextResponse.json(
        { success: false, message: "Access denied" },
        { status: 403 }
      );
    }

    await connectToDatabase();
    void Room; // make sure the Room model is registered for populate

    const stays = await Stay.find({ userId: params.id })
      .sort({ moveInDate: 1 })
      .populate("roomId", "building roomNumber floor")
      .populate("roomHistory.roomId", "building roomNumber floor")
      .lean();

    const now = Date.now();
    const shaped = stays.map((s: any) => {
      const end = s.moveOutDate ? new Date(s.moveOutDate).getTime() : now;
      return {
        ...s,
        durationDays: Math.max(
          0,
          Math.round((end - new Date(s.moveInDate).getTime()) / DAY)
        ),
      };
    });

    let activity: unknown[] = [];
    if (isAdmin(user)) {
      activity = await AuditLog.find({ userId: params.id })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
    }

    return NextResponse.json({ success: true, stays: shaped, activity });
  } catch (error) {
    console.error("Get stays error:", error);
    return NextResponse.json(
      { success: false, message: "Internal server error" },
      { status: 500 }
    );
  }
}
