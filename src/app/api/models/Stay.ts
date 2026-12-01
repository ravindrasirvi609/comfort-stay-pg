import mongoose, { Schema } from "mongoose";

/**
 * One continuous stay of a resident: from a move-in until a move-out.
 * A resident who leaves and comes back gets a NEW Stay each time, so the full
 * history is never overwritten. The stay that is still running has
 * `isCurrent: true` and no `moveOutDate`.
 */
const StaySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    // Kept on the stay so history survives even if the user record changes
    name: { type: String },
    email: { type: String },

    moveInDate: { type: Date, required: true },
    moveOutDate: { type: Date, default: null },
    isCurrent: { type: Boolean, default: true },

    // Room the stay started in, and every move between rooms during the stay
    roomId: { type: Schema.Types.ObjectId, ref: "Room" },
    bedNumber: { type: Number },
    roomHistory: [
      {
        _id: false,
        roomId: { type: Schema.Types.ObjectId, ref: "Room" },
        bedNumber: { type: Number },
        from: { type: Date, required: true },
        to: { type: Date, default: null },
        reason: { type: String },
      },
    ],

    // How the stay began / ended
    entryType: {
      type: String,
      enum: [
        "new-registration", // approved from a pending registration
        "returning", // reactivated from the inactive list
        "admin-edit", // made active again by editing the user record
        "backfill", // reconstructed from older data
      ],
      required: true,
    },
    exitReason: { type: String },

    createdBy: {
      _id: { type: String },
      name: { type: String },
    },
    endedBy: {
      _id: { type: String },
      name: { type: String },
    },
  },
  { timestamps: true }
);

StaySchema.index({ userId: 1, moveInDate: -1 });
// A resident can have at most one running stay
StaySchema.index(
  { userId: 1 },
  {
    unique: true,
    name: "one_current_stay_per_user",
    partialFilterExpression: { isCurrent: true },
  }
);

const Stay = mongoose.models.Stay || mongoose.model("Stay", StaySchema);
export default Stay;
