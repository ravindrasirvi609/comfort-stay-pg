import { NextRequest, NextResponse } from "next/server";
import { connectToDatabase } from "@/app/lib/db";
import { isAuthenticated } from "@/app/lib/auth";
import { isAdmin } from "@/app/utils/roleCheck";
import User from "@/app/api/models/User";
import Room from "@/app/api/models/Room";
import UserArchive from "@/app/api/models/UserArchive";
import Notification from "@/app/api/models/Notification";
import { differenceInDays } from "date-fns";
import { syncRoomOccupancy } from "@/app/lib/roomOccupancy";
import { endStay, logAudit } from "@/app/lib/stayHistory";

export async function POST(
  request: NextRequest,
  props: { params: Promise<{ id: string }> }
) {
  const params = await props.params;

  try {
    // Check if user is authenticated
    const { isAuth, user } = await isAuthenticated();

    if (!isAuth || !user) {
      return NextResponse.json(
        { success: false, message: "Not authenticated" },
        { status: 401 }
      );
    }

    // Only admins can initiate checkout for any user, normal users can only checkout themselves
    if (user._id !== params.id && !isAdmin(user)) {
      return NextResponse.json(
        { success: false, message: "Access denied" },
        { status: 403 }
      );
    }

    await connectToDatabase();

    // Get the checkout data from request
    const body = await request.json();
    const {
      archiveReason = "Completed Stay",
      exitSurvey = null,
      skipSurvey = false,
      adminComments = "",
    } = body;

    // Find the user to checkout
    const userToCheckout = await User.findById(params.id);

    if (!userToCheckout) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    // Check if user is already checked out
    if (userToCheckout.moveOutDate && !userToCheckout.isActive) {
      return NextResponse.json(
        { success: false, message: "User has already been checked out" },
        { status: 400 }
      );
    }

    // Remember the room so its occupancy can be recounted after checkout
    const checkedOutRoomId = userToCheckout.roomId;

    // Calculate the stay duration
    const moveInDate = userToCheckout.moveInDate || userToCheckout.createdAt;
    const moveOutDate = new Date();
    const stayDuration = differenceInDays(moveOutDate, moveInDate);

    // Create archive record with appropriate fields
    const archiveRecord = new UserArchive({
      ...userToCheckout.toObject(),
      userId: userToCheckout._id,
      archiveReason,
      archiveDate: new Date(),
      exitSurveyCompleted: !!exitSurvey || skipSurvey,
      stayDuration,
      exitFeedback: exitSurvey,
      moveOutDate,
      isActive: false,
      isOnNoticePeriod: false,
    });

    await archiveRecord.save();

    // Notify all admins that a checkout has occurred
    const adminUsers = await User.find({ role: "admin" });
    const notificationPromises = adminUsers.map((admin) => {
      return Notification.create({
        userId: admin._id,
        title: "Checkout Completed",
        message: `${userToCheckout.name} has been checked out. ${adminComments ? `Admin comments: ${adminComments}` : ""}`,
        type: "Checkout",
        isRead: false,
        isActive: true,
        relatedId: archiveRecord._id,
        relatedModel: "UserArchive",
      });
    });
    await Promise.all(notificationPromises);

    // Update user record to reflect checkout
    userToCheckout.isActive = false;
    userToCheckout.isOnNoticePeriod = false;
    userToCheckout.moveOutDate = moveOutDate;
    userToCheckout.roomId = null;
    userToCheckout.bedNumber = null;
    await userToCheckout.save();

    // Recount occupancy from actual residents
    await syncRoomOccupancy(checkedOutRoomId);

    // Close this stay in the history
    await endStay({
      userId: userToCheckout._id,
      moveOutDate,
      reason: archiveReason,
      actor: user,
    });
    await logAudit({
      action: "user.checkout",
      entity: "User",
      entityId: userToCheckout._id,
      userId: userToCheckout._id,
      actor: user,
      before: { roomId: checkedOutRoomId, isActive: true },
      after: { isActive: false, moveOutDate, archiveReason },
    });

    return NextResponse.json({
      success: true,
      message: "User has been successfully checked out",
      archiveId: archiveRecord._id,
    });
  } catch (error: unknown) {
    console.error("Error checking out user:", error);
    return NextResponse.json(
      {
        success: false,
        message: "Internal server error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}

// Endpoint to get checkout details if a user wants to complete their exit survey later
export async function GET(
  request: NextRequest,
  props: { params: Promise<{ id: string }> }
) {
  const params = await props.params;

  try {
    // Check if user is authenticated
    const { isAuth, user } = await isAuthenticated();

    if (!isAuth || !user) {
      return NextResponse.json(
        { success: false, message: "Not authenticated" },
        { status: 401 }
      );
    }

    // Only admins or the specific user can see checkout details
    if (user._id !== params.id && !isAdmin(user)) {
      return NextResponse.json(
        { success: false, message: "Access denied" },
        { status: 403 }
      );
    }

    await connectToDatabase();

    // Find the archive record for this user
    const archiveRecord = await UserArchive.findOne({
      _id: { $ne: user._id }, // Using _id as a reference since we convert user object
      email: user.email, // Using email as fallback to find the record
    }).sort({ archiveDate: -1 }); // Get the most recent archive record

    if (!archiveRecord) {
      return NextResponse.json(
        { success: false, message: "No checkout record found" },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      checkout: {
        archiveDate: archiveRecord.archiveDate,
        stayDuration: archiveRecord.stayDuration,
        exitSurveyCompleted: archiveRecord.exitSurveyCompleted,
        moveOutDate: archiveRecord.moveOutDate,
      },
    });
  } catch (error: unknown) {
    console.error("Error retrieving checkout details:", error);
    return NextResponse.json(
      {
        success: false,
        message: "Internal server error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}

// Update an existing checkout record (for example to add exit survey responses later)
export async function PUT(
  request: NextRequest,
  props: { params: Promise<{ id: string }> }
) {
  const params = await props.params;

  try {
    // Check if user is authenticated
    const { isAuth, user } = await isAuthenticated();

    if (!isAuth || !user) {
      return NextResponse.json(
        { success: false, message: "Not authenticated" },
        { status: 401 }
      );
    }

    // Only the specific user or admin can update checkout details
    if (user._id !== params.id && !isAdmin(user)) {
      return NextResponse.json(
        { success: false, message: "Access denied" },
        { status: 403 }
      );
    }

    await connectToDatabase();

    const body = await request.json();
    const { exitSurvey } = body;

    if (!exitSurvey) {
      return NextResponse.json(
        { success: false, message: "Exit survey data is required" },
        { status: 400 }
      );
    }

    // Find the archive record for this user
    const archiveRecord = await UserArchive.findOne({
      _id: { $ne: user._id },
      email: user.email,
    }).sort({ archiveDate: -1 }); // Get the most recent archive record

    if (!archiveRecord) {
      return NextResponse.json(
        { success: false, message: "No checkout record found" },
        { status: 404 }
      );
    }

    // Update the archive record with survey data
    archiveRecord.exitFeedback = exitSurvey;
    archiveRecord.exitSurveyCompleted = true;
    await archiveRecord.save();

    return NextResponse.json({
      success: true,
      message: "Exit survey submitted successfully",
    });
  } catch (error: unknown) {
    console.error("Error updating checkout details:", error);
    return NextResponse.json(
      {
        success: false,
        message: "Internal server error",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}
