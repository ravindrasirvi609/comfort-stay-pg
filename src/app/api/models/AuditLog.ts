import mongoose, { Schema } from "mongoose";

/**
 * Append-only record of sensitive admin actions: who did what, to whom,
 * when, and what the values were before and after.
 */
const AuditLogSchema = new Schema(
  {
    action: { type: String, required: true }, // e.g. "payment.create"
    entity: {
      type: String,
      enum: ["User", "Payment", "Stay", "Room"],
      required: true,
    },
    entityId: { type: String },
    // The resident this action concerns (for per-resident timelines)
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    actor: {
      _id: { type: String },
      name: { type: String },
      role: { type: String },
    },
    before: { type: Schema.Types.Mixed },
    after: { type: Schema.Types.Mixed },
    note: { type: String },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

AuditLogSchema.index({ userId: 1, createdAt: -1 });
AuditLogSchema.index({ entity: 1, entityId: 1, createdAt: -1 });

const AuditLog =
  mongoose.models.AuditLog || mongoose.model("AuditLog", AuditLogSchema);
export default AuditLog;
