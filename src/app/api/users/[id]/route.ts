import { NextRequest, NextResponse } from "next/server";
import { connectToDatabase } from "@/app/lib/db";
import { isAuthenticated, isAdmin } from "@/app/lib/auth";
import User from "@/app/api/models/User";
import Room from "@/app/api/models/Room";
import UserArchive from "@/app/api/models/UserArchive";
import {
  validateSpecificBed,
  validateAndFindAvailableBed,
} from "@/app/lib/bedValidation";
import { differenceInDays } from "date-fns";
import { syncRoomsOccupancy } from "@/app/lib/roomOccupancy";
import {
  startStay,
  endStay,
  recordRoomChange,
  updateCurrentStayMoveIn,
  logAudit,
} from "@/app/lib/stayHistory";

// Get a single user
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

    // Users can only view their own profile unless they are admin
    if (user._id !== params.id && !isAdmin(user)) {
      return NextResponse.json(
        { success: false, message: "Access denied" },
        { status: 403 }
      );
    }

    await connectToDatabase();

    // Find user by ID
    const userData = await User.findById(params.id)
      .select("-password")
      .populate("roomId")
      .populate({
        path: "payments",
        options: { sort: { paymentDate: -1 } },
      });

    if (!userData) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      user: userData,
    });
  } catch (error) {
    console.error("Get user error:", error);
    return NextResponse.json(
      { success: false, message: "Internal server error" },
      { status: 500 }
    );
  }
}

// Update a user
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

    // Only admins can update any user, normal users can only update their own profile
    if (user._id !== params.id && !isAdmin(user)) {
      return NextResponse.json(
        { success: false, message: "Access denied" },
        { status: 403 }
      );
    }

    await connectToDatabase();

    const userData = await request.json();
    console.log("Update request data:", JSON.stringify(userData));

    // Find the user with string ID conversion
    const userId = params.id.toString();
    const userToUpdate = await User.findById(userId);

    if (!userToUpdate) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    // Rooms whose occupancy may change (recounted after the save below)
    const previousRoomId = userToUpdate.roomId;
    const before = {
      isActive: userToUpdate.isActive,
      roomId: userToUpdate.roomId,
      bedNumber: userToUpdate.bedNumber,
      moveInDate: userToUpdate.moveInDate,
      moveOutDate: userToUpdate.moveOutDate,
    };

    // Normal users can only update certain fields
    if (!isAdmin(user)) {
      // Filter out fields that normal users can't update
      const { name, phone } = userData;

      // Only update allowed fields
      if (name) userToUpdate.name = name;
      if (phone) userToUpdate.phone = phone;
    } else {
      // Admins can update all fields except password
      const {
        name,
        email,
        phone,
        fathersName,
        permanentAddress,
        city,
        state,
        guardianMobileNumber,
        validIdType,
        companyName,
        companyAddress,
        depositFees,
        validIdPhoto,
        profileImage,
        documents,
        pgId,
        roomId,
        bedNumber,
        moveInDate,
        moveOutDate,
        isActive,
        vehicleNumber,
      } = userData;

      if (name) userToUpdate.name = name;
      if (email) userToUpdate.email = email;
      if (phone) userToUpdate.phone = phone;
      if (fathersName) userToUpdate.fathersName = fathersName;
      if (permanentAddress) userToUpdate.permanentAddress = permanentAddress;
      if (city) userToUpdate.city = city;
      if (state) userToUpdate.state = state;
      if (guardianMobileNumber)
        userToUpdate.guardianMobileNumber = guardianMobileNumber;
      if (validIdType) userToUpdate.validIdType = validIdType;
      if (companyName !== undefined) userToUpdate.companyName = companyName;
      if (companyAddress !== undefined)
        userToUpdate.companyAddress = companyAddress;
      if (depositFees !== undefined) userToUpdate.depositFees = depositFees;
      if (validIdPhoto) userToUpdate.validIdPhoto = validIdPhoto;
      if (profileImage) userToUpdate.profileImage = profileImage;
      if (documents) userToUpdate.documents = documents;
      if (pgId) userToUpdate.pgId = pgId;
      if (vehicleNumber !== undefined) userToUpdate.vehicleNumber = vehicleNumber;
      // Handle room assignment
      if (roomId !== undefined) {
        // If room is being changed and no bed number is specified, auto-assign one
        if (bedNumber === undefined) {
          const bedValidation = await validateAndFindAvailableBed(
            roomId.toString(),
            userToUpdate._id.toString()
          );

          if (!bedValidation.isValid) {
            return NextResponse.json(
              { success: false, message: bedValidation.message },
              { status: 400 }
            );
          }

          userToUpdate.bedNumber = bedValidation.bedNumber;
        }

        userToUpdate.roomId = roomId;
      }

      // Validate bed number assignment
      if (bedNumber !== undefined) {
        // Determine which room to validate against
        const roomToValidate =
          roomId !== undefined ? roomId : userToUpdate.roomId;

        if (!roomToValidate) {
          return NextResponse.json(
            {
              success: false,
              message: "Cannot assign bed number without a room assignment",
            },
            { status: 400 }
          );
        }

        // Validate the specific bed number
        const bedValidation = await validateSpecificBed(
          roomToValidate.toString(),
          bedNumber,
          userToUpdate._id.toString()
        );

        if (!bedValidation.isValid) {
          return NextResponse.json(
            { success: false, message: bedValidation.message },
            { status: 400 }
          );
        }

        userToUpdate.bedNumber = bedNumber;
      }

      if (moveInDate) userToUpdate.moveInDate = moveInDate;
      if (moveOutDate) userToUpdate.moveOutDate = moveOutDate;
      if (isActive !== undefined) userToUpdate.isActive = isActive;
    }

    // Update timestamps
    userToUpdate.updatedAt = new Date();

    // Save the updated user and handle potential mongoose validation errors
    try {
      const savedUser = await userToUpdate.save();
      console.log("User updated successfully:", savedUser._id);

      // Room or active state may have changed: recount both affected rooms
      await syncRoomsOccupancy([previousRoomId, savedUser.roomId]);

      // Keep the stay history in step with what changed
      const after = {
        isActive: savedUser.isActive,
        roomId: savedUser.roomId,
        bedNumber: savedUser.bedNumber,
        moveInDate: savedUser.moveInDate,
        moveOutDate: savedUser.moveOutDate,
      };
      const sameId = (a: unknown, b: unknown) => String(a ?? "") === String(b ?? "");
      const sameDate = (a: unknown, b: unknown) =>
        (a ? new Date(a as string).getTime() : 0) ===
        (b ? new Date(b as string).getTime() : 0);

      if (isAdmin(user)) {
        if (!before.isActive && after.isActive) {
          await startStay({
            userId: savedUser._id,
            roomId: savedUser.roomId,
            bedNumber: savedUser.bedNumber,
            moveInDate: savedUser.moveInDate,
            entryType: "admin-edit",
            actor: user,
          });
        } else if (before.isActive && !after.isActive) {
          await endStay({
            userId: savedUser._id,
            moveOutDate: savedUser.moveOutDate,
            reason: "Marked inactive via user edit",
            actor: user,
          });
        } else if (after.isActive) {
          if (
            savedUser.roomId &&
            (!sameId(before.roomId, after.roomId) ||
              !sameId(before.bedNumber, after.bedNumber))
          ) {
            await recordRoomChange({
              userId: savedUser._id,
              newRoomId: savedUser.roomId,
              newBedNumber: savedUser.bedNumber,
              reason: "Changed via user edit",
            });
          }
          if (
            savedUser.moveInDate &&
            !sameDate(before.moveInDate, after.moveInDate)
          ) {
            await updateCurrentStayMoveIn(savedUser._id, savedUser.moveInDate);
          }
        }

        const changed =
          before.isActive !== after.isActive ||
          !sameId(before.roomId, after.roomId) ||
          !sameId(before.bedNumber, after.bedNumber) ||
          !sameDate(before.moveInDate, after.moveInDate) ||
          !sameDate(before.moveOutDate, after.moveOutDate);
        if (changed) {
          await logAudit({
            action: "user.edit",
            entity: "User",
            entityId: savedUser._id,
            userId: savedUser._id,
            actor: user,
            before,
            after,
          });
        }
      }

      return NextResponse.json({
        success: true,
        message: "User updated successfully",
        user: {
          _id: savedUser._id,
          name: savedUser.name,
          email: savedUser.email,
          role: savedUser.role,
        },
      });
    } catch (saveError: unknown) {
      console.error("Error saving user:", saveError);
      return NextResponse.json(
        {
          success: false,
          message: "Failed to save user data",
          error:
            saveError instanceof Error ? saveError.message : "Unknown error",
        },
        { status: 400 }
      );
    }
  } catch (error: unknown) {
    console.error("Update user error:", error);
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

// Delete a user (admin only)
export async function DELETE(
  request: NextRequest,
  props: { params: Promise<{ id: string }> }
) {
  const params = await props.params;
  try {
    // Check if user is authenticated and is an admin
    const { isAuth, user } = await isAuthenticated();

    if (!isAuth || !user) {
      return NextResponse.json(
        { success: false, message: "Not authenticated" },
        { status: 401 }
      );
    }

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

    // Get key and deposit return data if provided
    const requestData = await request.json().catch(() => ({}));
    const { keyIssued, depositReturn, remarks } = requestData;

    // Find the user
    const userToDelete = await User.findById(params.id).populate("roomId");

    if (!userToDelete) {
      return NextResponse.json(
        { success: false, message: "User not found" },
        { status: 404 }
      );
    }

    try {
      // Remember the room so its occupancy can be recounted afterwards
      const vacatedRoomId = userToDelete.roomId;

      // Calculate the stay duration
      const moveInDate = userToDelete.moveInDate || userToDelete.createdAt;
      const moveOutDate = new Date();
      const stayDuration = differenceInDays(moveOutDate, moveInDate);

      // Update key status and deposit return information
      userToDelete.keyIssued = keyIssued || false;

      if (depositReturn) {
        userToDelete.depositReturn = {
          amount: depositReturn.amount,
          date: depositReturn.date || new Date(),
        };
      }

      // Always create a new archive record for each stay — never overwrite an
      // existing one. Each checkout produces its own permanent archive entry so
      // that a returning resident's full stay history is preserved.
      const userObj = userToDelete.toObject();
      delete userObj._id; // Remove the original _id to let MongoDB generate a new one

      const archiveRecord = new UserArchive({
        ...userObj,
        userId: userToDelete._id, // Store the original user ID as a reference
        archiveReason: "Other",   // Default reason for admin deactivation
        archiveDate: new Date(),
        exitSurveyCompleted: false,
        stayDuration,
        moveOutDate,
        isActive: false,
        isOnNoticePeriod: false,
        keyIssued: keyIssued || false,
        remarks: remarks || "",
        depositReturn: depositReturn || undefined,
      });

      await archiveRecord.save();

      // Mark the user as inactive (but not deleted) and clear stay metadata
      userToDelete.isActive = false;
      userToDelete.isOnNoticePeriod = false;
      userToDelete.moveOutDate = moveOutDate;
      userToDelete.roomId = null;
      userToDelete.bedNumber = null;
      await userToDelete.save();

      // Recount occupancy from actual residents
      await syncRoomsOccupancy([vacatedRoomId]);

      // Close this stay in the history
      await endStay({
        userId: userToDelete._id,
        moveOutDate,
        reason: "Other",
        actor: user,
      });
      await logAudit({
        action: "user.deactivate",
        entity: "User",
        entityId: userToDelete._id,
        userId: userToDelete._id,
        actor: user,
        before: { roomId: vacatedRoomId, isActive: true },
        after: { isActive: false, moveOutDate },
      });

      return NextResponse.json({
        success: true,
        message: "User deactivated successfully",
      });
    } catch (error) {
      console.error("Error during user deactivation:", error);
      return NextResponse.json(
        { success: false, message: "Failed to deactivate user" },
        { status: 500 }
      );
    }
  } catch (error) {
    console.error("Delete user error:", error);
    return NextResponse.json(
      { success: false, message: "Internal server error" },
      { status: 500 }
    );
  }
}
