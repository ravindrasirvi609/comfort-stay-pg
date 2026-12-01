import { NextRequest, NextResponse } from "next/server";
import { connectToDatabase } from "@/app/lib/db";
import { isAuthenticated, isAdmin } from "@/app/lib/auth";
import { User, Room, RoomChangeRequest, Notification } from "@/app/api/models";
import { validateAndFindAvailableBed } from "@/app/lib/bedValidation";
import mongoose from "mongoose";
import {
  syncRoomsOccupancy,
  countActiveResidents,
} from "@/app/lib/roomOccupancy";
import { recordRoomChange, logAudit } from "@/app/lib/stayHistory";

// Handle room change request (admin only)
export async function POST(request: NextRequest) {
  try {
    // Check if user is authenticated
    const { isAuth, user } = await isAuthenticated();

    if (!isAuth || !user) {
      return NextResponse.json(
        { success: false, message: "Not authenticated" },
        { status: 401 }
      );
    }

    // Check if user is admin
    if (!isAdmin(user)) {
      return NextResponse.json(
        {
          success: false,
          message: "Access denied. Admin privileges required.",
        },
        { status: 403 }
      );
    }

    await connectToDatabase();

    // Get data from request
    const { userId, newRoomId } = await request.json();

    if (!userId || !newRoomId) {
      return NextResponse.json(
        { success: false, message: "User ID and new room ID are required" },
        { status: 400 }
      );
    }

    // Get the user with their room details
    const userToUpdate = await User.findById(userId);

    if (!userToUpdate) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    // Check if user is already in a room
    if (!userToUpdate.roomId) {
      return NextResponse.json(
        { success: false, message: "User doesn't have a room assigned yet" },
        { status: 400 }
      );
    }

    // Check if the new room exists and is available
    const newRoom = await Room.findById(newRoomId);

    if (!newRoom) {
      return NextResponse.json(
        { success: false, message: "Room not found" },
        { status: 404 }
      );
    }

    // Check if new room has space
    // (counted from actual residents, not the stored counter)
    const newRoomResidents = await countActiveResidents(
      newRoom._id,
      userId
    );
    if (newRoomResidents >= newRoom.capacity) {
      return NextResponse.json(
        {
          success: false,
          message: "The selected room is already fully occupied",
        },
        { status: 400 }
      );
    }

    // Get the current room
    const currentRoom = await Room.findById(userToUpdate.roomId);

    if (!currentRoom) {
      return NextResponse.json(
        { success: false, message: "Current room not found" },
        { status: 404 }
      );
    }

    // Find an available bed number in the new room using validation utility
    const bedValidation = await validateAndFindAvailableBed(
      newRoom._id.toString()
    );

    if (!bedValidation.isValid) {
      return NextResponse.json(
        { success: false, message: bedValidation.message },
        { status: 400 }
      );
    }

    const newBedNumber = bedValidation.bedNumber;

    // Start a transaction
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
      // Store the old room details for record-keeping
      const oldRoomId = userToUpdate.roomId;
      const oldBedNumber = userToUpdate.bedNumber || 0;

      // Update user's room assignment
      userToUpdate.roomId = newRoom._id;
      userToUpdate.bedNumber = newBedNumber;
      await userToUpdate.save({ session });

      // Recount occupancy of both rooms from the actual residents
      await syncRoomsOccupancy([oldRoomId, newRoom._id], session);

      // Note the move inside this resident's current stay
      await recordRoomChange({
        userId: userToUpdate._id,
        newRoomId: newRoom._id,
        newBedNumber: newBedNumber,
        reason: "Room change",
        session,
      });

      // Create a record of the room change
      const roomChangeRecord = new RoomChangeRequest({
        userId: userToUpdate._id,
        oldRoomId: oldRoomId,
        newRoomId: newRoom._id,
        oldBedNumber: oldBedNumber,
        newBedNumber: newBedNumber,
        status: "Completed",
        requestedAt: new Date(),
        completedAt: new Date(),
        isActive: true,
      });

      await roomChangeRecord.save({ session });

      // Create notification for all admins
      const adminUsers = await User.find({ role: "admin" });
      const notificationPromises = adminUsers.map((admin) => {
        return Notification.create({
          userId: admin._id,
          title: "Room Change Completed",
          message: `${userToUpdate.name || "A resident"} has been moved from Room ${currentRoom.roomNumber} to Room ${newRoom.roomNumber}`,
          type: "RoomChange",
          isRead: false,
          isActive: true,
          relatedId: roomChangeRecord._id,
          relatedModel: "RoomChangeRequest",
        });
      });
      await Promise.all(notificationPromises);

      // Create notification for the user
      await Notification.create({
        userId: userToUpdate._id,
        title: "Your Room Has Been Changed",
        message: `You have been moved from Room ${currentRoom.roomNumber} (Bed #${oldBedNumber}) to Room ${newRoom.roomNumber} (Bed #${newBedNumber})`,
        type: "RoomChange",
        isRead: false,
        isActive: true,
        relatedId: roomChangeRecord._id,
        relatedModel: "RoomChangeRequest",
      });

      // Commit the transaction
      await session.commitTransaction();
      session.endSession();

      await logAudit({
        action: "user.room-change",
        entity: "User",
        entityId: userToUpdate._id,
        userId: userToUpdate._id,
        actor: user,
        before: { roomId: oldRoomId, bedNumber: oldBedNumber },
        after: { roomId: newRoom._id, bedNumber: newBedNumber },
      });

      return NextResponse.json({
        success: true,
        message: "Room change successful",
        data: {
          roomNumber: newRoom.roomNumber,
          roomType: newRoom.type,
          bedNumber: newBedNumber,
        },
      });
    } catch (error) {
      // Abort the transaction on error
      await session.abortTransaction();
      session.endSession();

      console.error("Room change transaction error:", error);

      // Unique-index violation: someone else just took this bed
      if ((error as { code?: number })?.code === 11000) {
        return NextResponse.json(
          {
            success: false,
            message:
              "That bed was just taken by another resident. Please pick the room again.",
          },
          { status: 409 }
        );
      }

      return NextResponse.json(
        { success: false, message: "Failed to change room" },
        { status: 500 }
      );
    }
  } catch (error) {
    console.error("Room change error:", error);
    return NextResponse.json(
      { success: false, message: "Internal server error" },
      { status: 500 }
    );
  }
}
