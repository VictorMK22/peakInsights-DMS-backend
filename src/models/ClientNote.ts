import mongoose, { Schema, Document } from "mongoose";
import { FormerAuthorSchema, IFormerAuthor } from "./shared/FormerAuthorSchema";

export interface IClientNote extends Document {
  clientId: mongoose.Types.ObjectId;
  authorId: mongoose.Types.ObjectId;
  formerAuthor?: IFormerAuthor; // snapshot once the author's account is gone
  body: string;
  /** Set whenever the body is changed after creation. */
  editedAt?: Date;
  editedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ClientNoteSchema = new Schema<IClientNote>(
  {
    clientId: { type: Schema.Types.ObjectId, ref: "Client", required: true },
    authorId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    formerAuthor: { type: FormerAuthorSchema },
    body: { type: String, required: true, trim: true },
    editedAt: { type: Date },
    editedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

ClientNoteSchema.index({ clientId: 1, createdAt: -1 });

export const ClientNoteModel = mongoose.model<IClientNote>(
  "ClientNote",
  ClientNoteSchema,
);