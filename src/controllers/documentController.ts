/**
 * documentController.ts
 *
 * DOCUMENTS ARE PURE FILE STORAGE.
 *
 * What documents do:
 *   ✅ Upload (single / multiple / folder)        POST   /documents
 *   ✅ List documents                              GET    /documents
 *   ✅ Get one document                            GET    /documents/:id
 *   ✅ Update metadata (title, desc, tags…)       PUT    /documents/:id
 *   ✅ Upload new file version                     POST   /documents/:id/versions
 *   ✅ List all versions                           GET    /documents/:id/versions
 *   ✅ Restore an older version                    PATCH  /documents/:id/versions/:vNum/restore
 *   ✅ Delete a specific version                   DELETE /documents/:id/versions/:vNum
 *   ✅ Patch inline text content (Yjs / editor)   PATCH  /documents/:id/content
 *   ✅ Delete document entirely                    DELETE /documents/:id
 *   ✅ Preview (DOCX→HTML, PDF, images)            GET    /documents/:id/preview
 *   ✅ Download                                    GET    /documents/:id/download
 *   ✅ Move to folder                              PUT    /documents/:id/move
 *   ✅ Activity log                                GET    /documents/:id/activity
 *   ✅ Create comment                              POST   /documents/:id/comments
 *   ✅ List comments                               GET    /documents/:id/comments
 *   ✅ Update own comment                          PUT    /documents/:id/comments/:commentId
 *   ✅ Delete own comment (owner/CEO deletes any)  DELETE /documents/:id/comments/:commentId
 *   ✅ Mark as read (read receipt, upsert)          POST   /documents/:id/read
 *   ✅ List who has read a document                 GET    /documents/:id/reads
 *
 * What documents do NOT do:
 *   ❌ TAT / efficiency / startTime / targetTatMinutes
 *   ❌ Status workflow  (pending_completion, completed)
 *   ❌ Supervisor approval
 *   ❌ Collaborators / accessControlList
 *   ❌ inviteCollaborator / removeCollaborator
 *
 * Everything performance/collaboration-related belongs to Tasks.
 */

import {
  OFFICE_PREVIEW_EXT,
  OFFICE_PREVIEW_MAX_BYTES,
  officeToHtml,
} from "../utils/officePreview";
import { Response, NextFunction } from "express";
import { AuthRequest } from "../types/auth";
import { DocumentModel } from "../models/Document";
import { SupervisorMapping } from "../models/SupervisorMapping";
import { ClientModel } from "../models/Client";
import { canAccess as canAccessClient } from "./clientController";
import { buildDeletePolicy } from "../utils/documentDeletionPolicy";
import { ClientFolderModel } from "../models/ClientFolder";
import { TaskModel } from "../models/Task";
import { createAuditLog } from "../utils/auditLogger";
import mongoose from "mongoose";
import { DocumentPriority } from "../types";
import { AuditLog } from "../models/AuditLog";
import { FolderModel } from "../models/Folder";
import { validateCategoryForDocument } from "./learningCategoryController";
import { CommentModel } from "../models/Comment";
import { DocumentReadModel } from "../models/DocumentRead";
import { redis } from "../config/redis";
import { buildCacheKey } from "../utils/cacheKey";
import { enqueueDocumentProcessing } from "../queues/documentQueue";
import { getLocalFileUrl } from "../middleware/upload";
import { buildSignedFileUrl } from "../utils/fileAccessToken";
import {
  deleteFromS3,
  downloadFromS3,
  getSignedFileUrl,
} from "../services/s3Storage";
import { ensureStoredFile } from "../utils/missingFile";
import { extractTextContent } from "../utils/extractTextContent";
import {
  buildSpreadsheetPreview,
  isSpreadsheetFile,
  MAX_SPREADSHEET_PREVIEW_BYTES,
} from "../utils/spreadsheetPreview";
import {
  resolveFolderType,
  cloneDocumentRecord,
  canAccessFolder,
} from "./folderController";

// ─────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────

export const invalidateCache = async (userId: string) => {
  try {
    if (!redis) return;
    const keys = await redis.keys(`docs:${userId}:*`);
    if (keys.length) await redis.del(keys);
  } catch {
    /* non-fatal */
  }
};

/**
 * Checks whether the requesting user can access a document.
 *
 * Access is granted to:
 *   - The document's owner
 *   - The CEO (always)
 *   - A supervisor who manages the document's owner
 *   - An active task collaborator whose task links to this document
 *   - Any user, for learning-type documents
 */
// Extracts a comparable ID string whether the field is a raw
// ObjectId/string, or has been populated into a full sub-document (an
// object with an _id) — plain `.toString()` on a populated Mongoose
// document returns a debug-inspect string, not the ID, so any
// comparison built on it silently fails. getDocument populates
// ownerId/supervisorId before calling canAccess, so this is a real,
// not just theoretical, distinction.
export const idOf = (value: unknown): string => {
  if (
    value &&
    typeof value === "object" &&
    "_id" in (value as Record<string, unknown>)
  ) {
    return String((value as { _id: unknown })._id);
  }
  return String(value ?? "");
};

/**
 * THE document visibility rule — one definition, used by the list,
 * the per-tab counts and search, so they can never disagree.
 *
 *   ceo          everything
 *   supervisor   their own documents, their active team's documents,
 *                documents that name them as supervisor, and learning
 *                material
 *   everyone     their own documents, documents linked to a task they
 *   else         are actively collaborating on, and learning material
 *   (accountant,
 *   sales_person,
 *   tech)
 *
 * Returns a Mongo filter fragment ({ $or: [...] }) to merge into a
 * Document query, or null when there is no restriction (CEO).
 */
export const buildDocumentVisibilityFilter = async (
  userId: string,
  role: string,
): Promise<{ $or: Record<string, unknown>[] } | null> => {
  if (role === "ceo") return null;
  const uid = new mongoose.Types.ObjectId(userId);

  if (role === "supervisor") {
    const maps = await SupervisorMapping.find({
      supervisorId: uid,
      status: "active",
    }).select("subordinateId");
    const subs = maps.map((m) => m.subordinateId);
    return {
      $or: [
        { ownerId: uid },
        { ownerId: { $in: subs } },
        { supervisorId: uid },
        { documentType: "learning" },
      ],
    };
  }

  // Own docs + docs linked to active tasks where the user collaborates
  const activeTasks = await TaskModel.find({
    status: "in_progress",
    documentId: { $exists: true },
    collaborators: { $elemMatch: { userId: uid, status: "active" } },
  }).select("documentId");
  const linkedIds = activeTasks.map((t) => t.documentId).filter(Boolean);
  return {
    $or: [
      { ownerId: uid },
      { _id: { $in: linkedIds } },
      { documentType: "learning" },
    ],
  };
};

const canAccess = async (
  doc: {
    ownerId: mongoose.Types.ObjectId | string;
    supervisorId?: mongoose.Types.ObjectId | string;
    clientId?: mongoose.Types.ObjectId | string;
    documentType?: string;
    _id: mongoose.Types.ObjectId | string;
  },
  userId: string,
  role: string,
): Promise<boolean> => {
  if (role === "ceo") return true;

  const ownerId = idOf(doc.ownerId);
  if (ownerId === userId) return true;

  // A document uploaded against a client is shared with everyone who can
  // access that client (e.g. the accountant allocated after a sales win).
  if (doc.clientId && (await canAccessClient(idOf(doc.clientId), userId, role)))
    return true;

  if (doc.documentType === "learning") return true;

  if (role === "supervisor") {
    if (idOf(doc.supervisorId) === userId) return true;
    const mapping = await SupervisorMapping.findOne({
      supervisorId: userId,
      subordinateId: ownerId,
      status: "active",
    });
    if (mapping) return true;
  }

  // Active task collaborator whose linked task references this document
  const collab = await TaskModel.findOne({
    documentId: doc._id,
    status: "in_progress",
    collaborators: {
      $elemMatch: {
        userId: new mongoose.Types.ObjectId(userId),
        status: "active",
      },
    },
  });
  if (collab) return true;

  return false;
};

/**
 * Checks whether the requesting user can *modify* a document (edit
 * metadata/content, upload/restore/delete a version, or delete the
 * document outright) — a narrower rule than read access (canAccess).
 *
 * Allowed:
 *   - The document's owner
 *   - The CEO (always) — Tech has no special access to others' documents
 *   - A supervisor, but only for 'learning' documents (training
 *     material is jointly maintained by supervisors even if they
 *     didn't personally upload it — matches the frontend's canEdit/
 *     canManage logic on the document detail & learning materials pages)
 */
const canModify = (
  doc: { ownerId: mongoose.Types.ObjectId | string; documentType?: string },
  userId: string,
  role: string,
): boolean => {
  if (role === "ceo") return true;
  if (idOf(doc.ownerId) === userId) return true;
  if (role === "supervisor" && doc.documentType === "learning") return true;
  return false;
};

/**
 * Deleting has its own rule, separate from canModify: see
 * utils/documentDeletionPolicy.ts (CEO always; Tech supervisors their own;
 * everyone else only while the company-wide switch is on, and then their own
 * documents or those of clients they are assigned to). It is async because it
 * reads the switch and the client assignments, so handlers build a policy
 * once with buildDeletePolicy() and test documents against it.
 */

/**
 * Replaces a document's fileUrl with a freshly-signed, short-lived
 * URL before it goes out in a response. Whatever was stored in the DB
 * at upload time is stale/unsigned and no longer servable on its own
 * — see utils/fileAccessToken.ts for why. Works on both plain objects
 * (.lean()) and full Mongoose documents (.toObject() first).
 */
export const attachSignedUrls = <
  T extends { fileKey?: string; fileUrl?: string },
>(
  input: T,
): T => {
  const plain = (
    typeof (input as any).toObject === "function"
      ? (input as any).toObject()
      : input
  ) as T;
  if (plain.fileKey) {
    plain.fileUrl = buildSignedFileUrl(plain.fileKey);
  }
  return plain;
};

export const attachSignedUrlsToMany = <
  T extends { fileKey?: string; fileUrl?: string },
>(
  docs: T[],
): T[] => docs.map((d) => attachSignedUrls(d));

// ─────────────────────────────────────────────────────────────────
// CHECK DUPLICATE FILENAMES
// Called by the upload page before actually sending files, so the
// user can be asked "overwrite or upload as new?" instead of silently
// ending up with two separate documents that happen to share a name.
// Scoped to the uploader's own documents in the target folder — the
// same boundary as folder semantics (no collision across folders),
// and you can only ever overwrite something you actually own/manage.
// ─────────────────────────────────────────────────────────────────
export const checkDuplicateFilenames = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { filenames, folderId } = req.body as {
      filenames: string[];
      folderId?: string | null;
    };

    if (!Array.isArray(filenames) || filenames.length === 0) {
      res
        .status(400)
        .json({ success: false, message: "filenames (array) is required" });
      return;
    }

    const existing = await DocumentModel.find({
      title: { $in: filenames },
      ownerId: req.user!.userId,
      folderId: folderId || null,
    }).select("title");

    const duplicates = existing.map((d) => ({
      fileName: d.title,
      documentId: d._id.toString(),
    }));
    res.json({ success: true, data: { duplicates } });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// CREATE DOCUMENT
// Supports: single file, multiple files, full folder uploads.
// All documents start as 'draft'. No TAT, no startTime ever.
// ─────────────────────────────────────────────────────────────────
export const createDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const files = (req.files as Express.Multer.File[]) ?? [];
    if (files.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "No files uploaded" });
    }

    // Working documents only carry: title (filename), description, date.
    // Priority is a storage/learning-only field — working docs have no priority
    // because they are task-driven and task priority governs urgency.
    const {
      description,
      tags,
      department,
      documentType: rawDocumentType,
      priority: rawPriority,
      categoryId,
    } = req.body;

    // Document type rules:
    //   CEO / Supervisor → 'learning' by default (they upload training materials).
    //                      They may explicitly choose 'storage' to override.
    //   Everyone else    → 'working' by default (task documents).
    //                      They may explicitly choose 'storage' for reference
    //                      files, or 'learning' to share training material.
    const uploaderRole = req.user!.role;
    let documentType: string;
    if (
      uploaderRole === "ceo" ||
      uploaderRole === "tech" ||
      uploaderRole === "supervisor"
    ) {
      documentType = rawDocumentType === "storage" ? "storage" : "learning";
    } else {
      // Any role may share learning material; everything else defaults to
      // working documents.
      documentType =
        rawDocumentType === "storage" || rawDocumentType === "learning"
          ? rawDocumentType
          : "working";
    }

    // Optional: attach the uploads to a client. Requires access to that
    // client, so a sales person can only file documents on their own leads.
    const clientIdRaw = req.body.clientId as string | undefined;
    let clientObjectId: mongoose.Types.ObjectId | undefined;
    if (clientIdRaw) {
      if (!mongoose.Types.ObjectId.isValid(clientIdRaw)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid client" });
      }
      const clientExists = await ClientModel.exists({ _id: clientIdRaw });
      if (!clientExists) {
        return res
          .status(404)
          .json({ success: false, message: "Client not found" });
      }
      if (!(await canAccessClient(clientIdRaw, req.user!.userId, uploaderRole))) {
        return res.status(403).json({
          success: false,
          message: "You don't have access to that client",
        });
      }
      clientObjectId = new mongoose.Types.ObjectId(clientIdRaw);
      // "learning" documents are readable by every user; client documents
      // must never default into that (management roles' upload default).
      if (documentType === "learning") documentType = "storage";
    }

    // Optional: file the uploads inside one of that client's folders
    // (the folders of the client's Documents tab, see ClientFolder).
    const clientFolderIdRaw = req.body.clientFolderId as string | undefined;
    let clientFolderObjectId: mongoose.Types.ObjectId | undefined;
    if (clientFolderIdRaw) {
      if (!clientObjectId) {
        return res.status(400).json({
          success: false,
          message: "clientFolderId can only be used together with clientId",
        });
      }
      if (!mongoose.Types.ObjectId.isValid(clientFolderIdRaw)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid client folder" });
      }
      const clientFolder = await ClientFolderModel.exists({
        _id: clientFolderIdRaw,
        clientId: clientObjectId,
      });
      if (!clientFolder) {
        return res
          .status(404)
          .json({ success: false, message: "Client folder not found" });
      }
      clientFolderObjectId = new mongoose.Types.ObjectId(clientFolderIdRaw);
    }

    // Optional category — available for every document type. It must be a
    // category of the same type that this user can see (shared, or their own).
    if (categoryId) {
      const check = await validateCategoryForDocument(
        String(categoryId),
        documentType as "working" | "storage" | "learning",
        req.user!.userId,
      );
      if (!check.ok) {
        return res.status(400).json({ success: false, message: check.message });
      }
    }

    // Optional: upload straight into an existing folder. Anything in
    // webkitRelativePaths (a dropped/selected folder) is rebuilt UNDER it.
    let basePath = "";
    let baseFolderId: any = null;
    let folderOwnerId: string = req.user!.userId;
    const targetFolderId = (req.body.targetFolderId ||
      req.query.targetFolderId) as string | undefined;
    if (targetFolderId) {
      if (!mongoose.Types.ObjectId.isValid(targetFolderId)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid target folder" });
      }
      const target = await FolderModel.findById(targetFolderId);
      if (!target || target.isDeleted) {
        return res
          .status(404)
          .json({ success: false, message: "Target folder not found" });
      }
      if (!(await canAccessFolder(target, req.user!.userId, uploaderRole))) {
        return res.status(403).json({
          success: false,
          message: "You don't have access to that folder",
        });
      }
      // A folder never mixes content from two tabs, so files take the
      // folder's type rather than the role default above.
      documentType = await resolveFolderType(target);
      basePath = target.path;
      baseFolderId = target._id;
      folderOwnerId = target.ownerId.toString();
    }

    let relativePaths: string[] = [];
    const rawPaths =
      (req.query.webkitRelativePaths as string | undefined) ??
      (req.body.webkitRelativePaths as string | undefined); // body fallback for backwards-compat

    if (rawPaths) {
      try {
        const parsed = JSON.parse(decodeURIComponent(rawPaths));
        if (!Array.isArray(parsed)) {
          return res.status(400).json({
            success: false,
            message: "webkitRelativePaths must be an array",
          });
        }
        relativePaths = parsed;
      } catch (e) {
        return res.status(400).json({
          success: false,
          message: "Invalid webkitRelativePaths: " + (e as Error).message,
        });
      }
    }

    if (relativePaths.length > 0 && relativePaths.length !== files.length) {
      return res.status(400).json({
        success: false,
        message: `Path count (${relativePaths.length}) does not match file count (${files.length})`,
      });
    }

    const mapping = await SupervisorMapping.findOne({
      subordinateId: req.user!.userId,
      status: "active",
    });

    const created = await Promise.all(
      files.map(async (file, idx) => {
        const relativePath = relativePaths[idx] || file.originalname;
        const parts = relativePath.split("/");
        const fileName = parts.pop() ?? file.originalname;

        // Rebuild folder hierarchy using upsert to avoid race conditions.
        // When multiple files in a folder upload run concurrently (Promise.all),
        // two files may both try to create the same parent folder at the same time.
        // findOneAndUpdate with upsert:true is atomic — whichever wins creates the
        // folder; the loser gets back the existing one instead of a duplicate key error.
        let parentFolderId = baseFolderId;
        let currentPath = basePath;
        for (const segment of parts) {
          currentPath += `/${segment}`;
          const folder = (await FolderModel.findOneAndUpdate(
            { path: currentPath, ownerId: folderOwnerId },
            {
              $setOnInsert: {
                name: segment,
                path: currentPath,
                parentFolderId,
                ownerId: folderOwnerId,
                documentType,
              },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true },
          )) as any;
          if (!folder) {
            throw new Error("Folder creation failed unexpectedly");
          }
          parentFolderId = folder._id;
        }

        const fileUrl = getLocalFileUrl(file.filename);
        const contentText = await extractTextContent(
          file.buffer,
          file.mimetype,
          file.originalname,
        );

        const doc = await DocumentModel.create({
          title: fileName,
          description,
          folderId: parentFolderId,
          fileType: file.mimetype,
          contentText,
          fileName: file.originalname,
          fileKey: file.filename,
          fileUrl,
          fileSize: file.size,
          // Set only for direct-to-S3 uploads too big to extract inline
          // (see services/documentDirectUpload.ts): "indexed" = searchable
          // from a partial read, "pending" = background indexer will do it,
          // "skipped" = not indexable.
          indexState: (file as any).indexState,
          indexedAt:
            (file as any).indexState === "indexed" ? new Date() : undefined,
          modifiedBy: new mongoose.Types.ObjectId(req.user!.userId),
          modifiedAt: new Date(),
          priority:
            documentType !== "working" ? (rawPriority ?? "medium") : undefined,
          ownerId: req.user!.userId,
          supervisorId: mapping?.supervisorId,
          clientId: clientObjectId,
          clientFolderId: clientFolderObjectId,
          departmentId: department ?? mapping?.departmentName,
          tags: tags ? (Array.isArray(tags) ? tags : [tags]) : [],
          documentType: documentType ?? "working",
          categoryId: categoryId ? categoryId : undefined,
          status: "draft",
        });

        // Very large direct-to-S3 files are stored but not text-indexed
        // (extraction needs the whole file in a serverless function's memory).
        if (!(file as any).skipProcessing) {
          await enqueueDocumentProcessing({
            documentId: doc._id.toString(),
            fileKey: file.filename,
            fileType: file.mimetype,
          });
        }
        await invalidateCache(req.user!.userId);
        await createAuditLog({
          documentId: doc._id.toString(),
          actorId: req.user!.userId,
          action: "created",
        });
        return doc;
      }),
    );

    return res.status(201).json({
      success: true,
      message: `${created.length} document(s) uploaded`,
      data: attachSignedUrlsToMany(created),
    });
  } catch (err) {
    next(err);
    return;
  }
};

// ─────────────────────────────────────────────────────────────────
// LIST DOCUMENTS
// ─────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────
// GET DOCUMENT TYPE COUNTS
//
// Powers the Working / Stored (/ Learning) tab badges. Previously
// each page counted root-level documents ONLY (`folderId=null`),
// which under-counted anything sitting inside a folder, and didn't
// count folders themselves at all — a tab could show "0" while
// actually containing an entire folder full of files.
//
// This counts, per type, both: folders of that type (any depth,
// same visibility rules as getDocuments) and documents of that type
// across ALL folders (not just root) — then reports folders,
// documents, and their sum for each tab.
// ─────────────────────────────────────────────────────────────────
export const getDocumentTypeCounts = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const uid = new mongoose.Types.ObjectId(req.user!.userId);
    const role = req.user!.role;

    // Same visibility rule getDocuments uses for documents.
    const docFilter: Record<string, unknown> = { isDeleted: { $ne: true } };
    const visibility = await buildDocumentVisibilityFilter(
      req.user!.userId,
      role,
    );
    if (visibility) Object.assign(docFilter, visibility);
    // ceo: no filter — sees everything

    // Same visibility rule getRootContents/getFolderContents use for folders.
    let folderOwnerFilter: Record<string, unknown> = {};
    if (role === "supervisor") {
      const maps = await SupervisorMapping.find({
        supervisorId: uid,
        status: "active",
      }).select("subordinateId");
      const subIds = maps.map((m) => m.subordinateId);
      folderOwnerFilter = { ownerId: { $in: [uid, ...subIds] } };
    } else if (role !== "ceo") {
      // accountant, sales_person, tech: their own folders only
      folderOwnerFilter = { ownerId: uid };
    }
    // ceo: no filter

    // Self-heal any folder in scope that predates the documentType
    // field, before counting — otherwise the count here can race
    // against getRootContents (which only heals folders it happens
    // to render) and briefly undercount a tab by one.
    const untagged = await FolderModel.find({
      ...folderOwnerFilter,
      documentType: { $exists: false },
    });
    await Promise.all(untagged.map((f) => resolveFolderType(f)));

    const types = ["working", "storage", "learning"] as const;

    const [docCounts, folderCounts] = await Promise.all([
      Promise.all(
        types.map((t) =>
          DocumentModel.countDocuments({ ...docFilter, documentType: t }),
        ),
      ),
      Promise.all(
        types.map((t) =>
          FolderModel.countDocuments({
            ...folderOwnerFilter,
            documentType: t,
            isDeleted: { $ne: true },
          }),
        ),
      ),
    ]);

    const counts: Record<
      string,
      { folders: number; documents: number; total: number }
    > = {};
    types.forEach((t, i) => {
      counts[t] = {
        folders: folderCounts[i],
        documents: docCounts[i],
        total: folderCounts[i] + docCounts[i],
      };
    });

    res.json({ success: true, data: { counts } });
    return;
  } catch (err) {
    next(err);
    return;
  }
};

export const getDocuments = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const cacheKey = buildCacheKey(req.user!.userId, req.query);
    const cached = redis ? await redis.get(cacheKey) : null;
    if (cached) {
      res.json(JSON.parse(cached));
      return;
    }

    const {
      priority,
      page = "1",
      limit = "20",
      ownerId: ownerF,
      supervisorId: supF,
      folderId,
      documentType,
      search,
      allFolders,
      starred,
      tags,
      readStatus,
      categoryId,
    } = req.query as Record<string, string>;

    const filter: Record<string, unknown> = { isDeleted: { $ne: true } };
    if (priority) filter["priority"] = priority;
    if (documentType) filter["documentType"] = documentType;
    if (search) filter["title"] = { $regex: search, $options: "i" };
    if (starred === "true") filter["isStarred"] = true;
    if (categoryId) filter["categoryId"] = categoryId;
    if (tags) {
      const tagList = tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      if (tagList.length) filter["tags"] = { $in: tagList };
    }

    const uid = new mongoose.Types.ObjectId(req.user!.userId);

    // readStatus narrows to documents the requester has/hasn't opened
    // (per DocumentRead). A user's read history is small relative to
    // the whole library, so pulling their read ids up front and
    // folding them into the main filter is cheap and keeps this
    // compatible with normal pagination — unlike filtering after the
    // page is fetched, the totals/pagination stay accurate.
    if (readStatus === "read" || readStatus === "unread") {
      // Only completed reads count — merely opening a material doesn't.
      const readIds = await DocumentReadModel.find({
        user: uid,
        ...COMPLETED_READ,
      }).distinct("documentId");
      filter["_id"] =
        readStatus === "read" ? { $in: readIds } : { $nin: readIds };
    }

    const visibility = await buildDocumentVisibilityFilter(
      req.user!.userId,
      req.user!.role,
    );
    if (visibility) {
      Object.assign(filter, visibility);
    } else {
      // CEO only: optional owner / supervisor drill-down filters
      if (ownerF) filter["ownerId"] = new mongoose.Types.ObjectId(ownerF);
      if (supF) filter["supervisorId"] = new mongoose.Types.ObjectId(supF);
    }

    // By default the document browser only shows the current folder
    // (folderId: null = root). Pickers that need a flat list of every
    // matching document regardless of which folder it lives in (e.g.
    // "choose a working document to attach to this task") pass
    // allFolders=true to skip this constraint — the Starred view does
    // the same thing implicitly, since a starred file could live
    // anywhere in the tree.
    if (allFolders === "true" || starred === "true") {
      // no folderId constraint — search across all folders
    } else if (folderId === "null") {
      filter["folderId"] = null;
    } else if (folderId) {
      filter["folderId"] = new mongoose.Types.ObjectId(folderId);
    } else {
      filter["folderId"] = null;
    }

    const skip = (Number(page) - 1) * Number(limit);
    const [documents, total] = await Promise.all([
      DocumentModel.find(filter)
        .populate("ownerId", "name email")
        .populate("supervisorId", "name email")
        .populate("folderId", "name path")
        .populate("categoryId", "name color icon")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(Number(limit))
        .lean(),
      DocumentModel.countDocuments(filter),
    ]);

    // Read receipts — cheap enough to attach on every list response
    // (indexed on documentId/user), and the library view needs both
    // "have I read this" and "how many people have" per card.
    const docIds = documents.map((d) => d._id);
    const [myReads, readerCounts] = docIds.length
      ? await Promise.all([
          DocumentReadModel.find({
            documentId: { $in: docIds },
            user: uid,
          })
            .select("documentId status")
            .lean(),
          DocumentReadModel.aggregate([
            {
              $match: {
                documentId: { $in: docIds },
                ...COMPLETED_READ,
              },
            },
            { $group: { _id: "$documentId", count: { $sum: 1 } } },
          ]),
        ])
      : [[], []];
    const myReadSet = new Set(
      myReads
        .filter((r) => (r as { status?: string }).status !== "opened")
        .map((r) => r.documentId.toString()),
    );
    const myOpenedSet = new Set(
      myReads
        .filter((r) => (r as { status?: string }).status === "opened")
        .map((r) => r.documentId.toString()),
    );
    const readerCountMap = new Map(
      readerCounts.map((r) => [r._id.toString(), r.count as number]),
    );
    const documentsWithReadState = documents.map((d) => ({
      ...d,
      hasRead: myReadSet.has(d._id.toString()),
      // "opened" = loaded or downloaded but not yet genuinely read.
      readStatus: myReadSet.has(d._id.toString())
        ? "read"
        : myOpenedSet.has(d._id.toString())
          ? "opened"
          : "unread",
      readerCount: readerCountMap.get(d._id.toString()) ?? 0,
    }));

    const response = {
      success: true,
      message: "Documents retrieved",
      data: { documents: attachSignedUrlsToMany(documentsWithReadState) },
      pagination: {
        page: Number(page),
        limit: Number(limit),
        total,
        totalPages: Math.ceil(total / Number(limit)),
      },
    };
    if (redis) await redis.set(cacheKey, JSON.stringify(response), "EX", 60);
    res.json(response);
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// GET ONE DOCUMENT
// ─────────────────────────────────────────────────────────────────
export const getDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id)
      .populate("ownerId", "name email")
      .populate("supervisorId", "name email")
      .populate("folderId", "name path")
      .populate("categoryId", "name color icon");

    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    await createAuditLog({
      documentId: req.params.id,
      actorId: req.user!.userId,
      action: "viewed",
    });

    const [myRead, readerCount] = await Promise.all([
      DocumentReadModel.findOne({
        documentId: doc._id,
        user: req.user!.userId,
      }).lean(),
      DocumentReadModel.countDocuments({
        documentId: doc._id,
        ...COMPLETED_READ,
      }),
    ]);
    const progress = readProgressSummary(myRead as ReadRow, doc);

    res.json({
      success: true,
      data: {
        document: {
          ...attachSignedUrls(doc),
          hasRead: progress.status === "read",
          readProgress: progress,
          readerCount,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Records that `userId` has read a document (creates the read receipt the
 * first time, otherwise refreshes lastReadAt). Shared by the explicit
 * "mark read" endpoint and by every route that actually serves the file
 * (preview / download), so a non-learning document keeps its receipt however the
 * person opens it. `increment` bumps readCount — off for the implicit paths
 * so re-opening a preview doesn't inflate the number.
 */
const recordDocumentRead = async (
  documentId: mongoose.Types.ObjectId | string,
  userId: string,
  increment: boolean,
) => {
  const now = new Date();
  const touch = {
    $set: { lastReadAt: now },
    ...(increment ? { $inc: { readCount: 1 } } : {}),
  };
  const existing = await DocumentReadModel.findOne({
    documentId,
    user: userId,
  });
  if (existing) {
    return DocumentReadModel.findByIdAndUpdate(existing._id, touch, {
      new: true,
    });
  }
  try {
    return await DocumentReadModel.create({
      documentId,
      user: userId,
      firstReadAt: now,
      lastReadAt: now,
      readCount: 1,
    });
  } catch (createErr: any) {
    // Two near-simultaneous first-reads both missed `existing` — the unique
    // (documentId, user) index rejected the second insert. Update the row
    // the other request won.
    if (createErr?.code === 11000) {
      return DocumentReadModel.findOneAndUpdate(
        { documentId, user: userId },
        touch,
        { new: true },
      );
    }
    throw createErr;
  }
};

// ── Read tracking rules ───────────────────────────────────────────
// Opening a learning material is NOT the same as reading it. A row is
// "opened" until the person has spent enough active time with it (measured
// on the server from heartbeats, so it can't be faked with one request) and,
// where the viewer can measure scrolling, reached the end. They can also
// confirm they've read it once they've given it at least half the expected
// time. Legacy rows have no status and count as read.
const COMPLETED_READ = { status: { $ne: "opened" } } as const;
const MAX_HEARTBEAT_SECONDS = 15; // most active time one heartbeat can add
const MIN_CONFIRM_SECONDS = 10; // floor for the manual "mark as read"
const CONFIRM_FRACTION = 0.5; // share of the required time before confirming
const SCROLL_COMPLETE_PCT = 80; // how far down counts as "got to the end"

/** Seconds of active reading a document warrants, from its size/length. */
const requiredReadSeconds = (doc: {
  contentText?: string;
  fileSize?: number;
}): number => {
  const words = doc.contentText
    ? doc.contentText.trim().split(/\s+/).length
    : 0;
  // ~40% of a 250 wpm read: enough to rule out opening and leaving, without
  // forcing people through every word of long material.
  if (words > 0) return Math.min(240, Math.max(20, Math.round((words / 250) * 60 * 0.4)));
  const mb = (doc.fileSize ?? 0) / (1024 * 1024);
  return Math.min(180, Math.max(20, Math.round(15 + mb * 20)));
};

type ReadRow = {
  status?: string;
  activeSeconds?: number;
  maxScrollPct?: number;
  scrollTracked?: boolean;
  downloaded?: boolean;
} | null;

/** The reading-progress summary the UI renders. */
const readProgressSummary = (
  row: ReadRow,
  doc: { contentText?: string; fileSize?: number },
) => {
  const requiredSeconds = requiredReadSeconds(doc);
  const status: "unread" | "opened" | "read" = !row
    ? "unread"
    : row.status === "opened"
      ? "opened"
      : "read";
  const activeSeconds = Math.round(row?.activeSeconds ?? 0);
  return {
    status,
    activeSeconds,
    requiredSeconds,
    scrollTracked: !!row?.scrollTracked,
    maxScrollPct: Math.round(row?.maxScrollPct ?? 0),
    canConfirm:
      status === "opened" &&
      (!!row?.downloaded ||
        activeSeconds >=
          Math.max(MIN_CONFIRM_SECONDS, requiredSeconds * CONFIRM_FRACTION)),
  };
};

/**
 * Record that a learning material was opened/downloaded — without counting
 * it as read. Creates an "opened" row if there isn't one; never downgrades
 * a completed read.
 */
const recordDocumentOpened = async (
  documentId: mongoose.Types.ObjectId | string,
  userId: string,
  downloaded = false,
) => {
  const now = new Date();
  const update = {
    $set: { lastReadAt: now, ...(downloaded ? { downloaded: true } : {}) },
    $setOnInsert: {
      status: "opened",
      firstReadAt: now,
      readCount: 1,
      activeSeconds: 0,
    },
  };
  try {
    return await DocumentReadModel.findOneAndUpdate(
      { documentId, user: userId },
      update,
      { new: true, upsert: true },
    );
  } catch (err: any) {
    if (err?.code === 11000) {
      return DocumentReadModel.findOneAndUpdate(
        { documentId, user: userId },
        { $set: update.$set },
        { new: true },
      );
    }
    throw err;
  }
};

/**
 * Best-effort open tracking for learning materials: never blocks or fails
 * the request that served the file. Previewing or downloading only marks the
 * material "opened"; it becomes "read" through reading progress.
 */
const markLearningReadQuietly = async (
  doc: { _id: mongoose.Types.ObjectId | string; documentType?: string },
  userId: string,
  downloaded = false,
) => {
  if (doc.documentType !== "learning") return;
  try {
    // Serving the file only counts as "opened" — see the read tracking rules.
    await recordDocumentOpened(doc._id, userId, downloaded);
    await invalidateCache(userId);
  } catch (err) {
    console.error("implicit open tracking failed:", err);
  }
};

// ─────────────────────────────────────────────────────────────────
// MARK AS READ
// Idempotent read receipt: creates the (document, user) row on first
// call, otherwise bumps lastReadAt/readCount on the existing one.
// Anyone with access to the document can mark it read — this mirrors
// canAccess rather than the narrower canManage, since reading a
// resource isn't a management action.
// ─────────────────────────────────────────────────────────────────
export const markDocumentRead = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id).select(
      "ownerId supervisorId documentType _id contentText fileSize",
    );
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    // Learning material: this is the person confirming they've read it, and
    // it only counts once they've spent a reasonable amount of time with it.
    if (doc.documentType === "learning") {
      const row = await DocumentReadModel.findOne({
        documentId: doc._id,
        user: req.user!.userId,
      });
      const progress = readProgressSummary(row as ReadRow, doc);
      if (progress.status === "read") {
        const readerCount = await DocumentReadModel.countDocuments({
          documentId: doc._id,
          ...COMPLETED_READ,
        });
        res.json({
          success: true,
          message: "Already marked as read",
          data: { read: row, readerCount, progress },
        });
        return;
      }
      if (!progress.canConfirm) {
        res.status(409).json({
          success: false,
          message:
            "Spend a little more time with this material before marking it as read",
          data: { progress },
        });
        return;
      }
      const read = await DocumentReadModel.findOneAndUpdate(
        { documentId: doc._id, user: req.user!.userId },
        {
          $set: {
            status: "read",
            completedAt: new Date(),
            completionMethod: "confirmed",
            lastReadAt: new Date(),
          },
          $inc: { readCount: 1 },
        },
        { new: true },
      );
      await invalidateCache(req.user!.userId);
      const readerCount = await DocumentReadModel.countDocuments({
        documentId: doc._id,
        ...COMPLETED_READ,
      });
      res.json({
        success: true,
        message: "Marked as read",
        data: {
          read,
          readerCount,
          progress: readProgressSummary(read as ReadRow, doc),
        },
      });
      return;
    }

    // Non-learning documents keep the simple receipt behaviour.
    const read = await recordDocumentRead(doc._id, req.user!.userId, true);
    await invalidateCache(req.user!.userId);
    const readerCount = await DocumentReadModel.countDocuments({
      documentId: doc._id,
      ...COMPLETED_READ,
    });
    res.json({
      success: true,
      message: "Marked as read",
      data: { read, readerCount },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// READING PROGRESS (heartbeat)
// The viewer calls this every few seconds while the person is actively
// looking at a learning material (tab visible, recent activity). Time is
// credited on the server — capped per beat and by the real time elapsed
// since the last beat — so a material only becomes "read" through real
// engagement, never by merely being opened. When enough active time has
// built up (and the reader reached the end, where scrolling is measurable)
// it completes automatically.
// ─────────────────────────────────────────────────────────────────
export const recordReadProgress = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id).select(
      "ownerId supervisorId documentType _id contentText fileSize",
    );
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }
    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }
    if (doc.documentType !== "learning") {
      res.json({ success: true, data: { progress: null } });
      return;
    }

    const claimed = Number(req.body?.seconds);
    const scrollRaw = req.body?.scrollPct;
    const scrollPct =
      typeof scrollRaw === "number" && Number.isFinite(scrollRaw)
        ? Math.min(100, Math.max(0, scrollRaw))
        : null;

    let row = await DocumentReadModel.findOne({
      documentId: doc._id,
      user: req.user!.userId,
    });
    if (!row) {
      row = await recordDocumentOpened(doc._id, req.user!.userId);
    }
    if (!row) {
      res.status(500).json({ success: false, message: "Could not track reading" });
      return;
    }

    if (row.status === "opened") {
      const now = new Date();
      const since = row.lastHeartbeatAt ?? row.lastReadAt ?? now;
      const elapsed = Math.max(0, (now.getTime() - since.getTime()) / 1000);
      const delta = Math.max(
        0,
        Math.min(
          Number.isFinite(claimed) ? claimed : 0,
          elapsed + 1, // can't credit more time than has actually passed
          MAX_HEARTBEAT_SECONDS,
        ),
      );
      row.activeSeconds = (row.activeSeconds ?? 0) + delta;
      row.lastHeartbeatAt = now;
      row.lastReadAt = now;
      if (scrollPct !== null) {
        row.scrollTracked = true;
        row.maxScrollPct = Math.max(row.maxScrollPct ?? 0, scrollPct);
      }

      const required = requiredReadSeconds(doc);
      const reachedEnd =
        !row.scrollTracked || (row.maxScrollPct ?? 0) >= SCROLL_COMPLETE_PCT;
      if (row.activeSeconds >= required && reachedEnd) {
        row.status = "read";
        row.completedAt = now;
        row.completionMethod = "engagement";
        row.readCount = (row.readCount ?? 0) + 1;
      }
      await row.save();
      if (row.status === "read") await invalidateCache(req.user!.userId);
    }

    const readerCount = await DocumentReadModel.countDocuments({
      documentId: doc._id,
      ...COMPLETED_READ,
    });
    res.json({
      success: true,
      data: { progress: readProgressSummary(row as ReadRow, doc), readerCount },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// LIST READERS
// Who has read this document, and when — the "read receipts" panel.
// Same access rule as viewing the document itself.
// ─────────────────────────────────────────────────────────────────
export const getDocumentReaders = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id).select(
      "ownerId supervisorId documentType _id",
    );
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    // Only people who completed it are "readers"; people who merely opened
    // it are reported as a count so owners can see who started but didn't
    // finish.
    const [reads, openedOnly] = await Promise.all([
      DocumentReadModel.find({ documentId: doc._id, ...COMPLETED_READ })
        .populate("user", "name email role")
        .sort({ lastReadAt: -1 })
        .lean(),
      DocumentReadModel.countDocuments({
        documentId: doc._id,
        status: "opened",
      }),
    ]);

    res.json({
      success: true,
      data: { readers: reads, total: reads.length, openedOnly },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// UPDATE METADATA
// Working docs: title, description only.
// Storage/learning: title, description, priority, tags.
// ─────────────────────────────────────────────────────────────────
export const updateDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    if (!canModify(doc, req.user!.userId, req.user!.role)) {
      res.status(403).json({
        success: false,
        message: "Only the owner or CEO can update this document",
      });
      return;
    }

    const { title, description, priority, tags, categoryId } =
      req.body as Partial<{
        title: string;
        description: string;
        priority: DocumentPriority;
        tags: string[];
        categoryId: string | null;
      }>;

    // findByIdAndUpdate rather than doc.field = x; doc.save() — a
    // full save() re-validates every required field on the document,
    // not just the ones being touched here. Any pre-existing record
    // missing an unrelated required field (e.g. a legacy row created
    // before fileKey/fileUrl were mandatory) would otherwise fail to
    // save at all, even for a title rename. $set + runValidators only
    // checks the fields actually being written.
    const update: Record<string, unknown> = {};
    if (title) update.title = title;
    if (description !== undefined) update.description = description;
    if (doc.documentType !== "working") {
      if (priority) update.priority = priority;
      if (tags) update.tags = tags;
    }
    if (categoryId !== undefined) {
      if (categoryId) {
        const check = await validateCategoryForDocument(
          categoryId,
          doc.documentType,
          // Personal categories belong to the document's owner, which may not
          // be the editor (a supervisor re-filing a subordinate's document).
          doc.documentType === "learning"
            ? req.user!.userId
            : String(doc.ownerId),
        );
        if (!check.ok) {
          res.status(400).json({ success: false, message: check.message });
          return;
        }
      }
      update.categoryId = categoryId
        ? new mongoose.Types.ObjectId(categoryId)
        : null;
    }

    await DocumentModel.findByIdAndUpdate(doc._id, { $set: update });
    Object.assign(doc, update); // keep the response in sync with what was actually written
    await createAuditLog({
      documentId: req.params.id,
      actorId: req.user!.userId,
      action: "edited",
    });
    res.json({
      success: true,
      message: "Document updated",
      data: { document: attachSignedUrls(doc) },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// GET INLINE TEXT CONTENT — what the "Edit Content" editor opens with.
// Uses the stored contentText; when that is empty (upload-time extraction
// skipped/failed, or the file arrived via direct-to-storage upload) it is
// extracted from the stored file on demand and saved, so the editor never
// opens blank for a document that plainly has content.
// ─────────────────────────────────────────────────────────────────
export const getDocumentContent = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }
    if (!canModify(doc, req.user!.userId, req.user!.role)) {
      res.status(403).json({
        success: false,
        message: "Only the owner or CEO can edit content",
      });
      return;
    }

    let content = doc.contentText ?? "";
    let extracted = false;
    if (!content.trim() && doc.fileKey) {
      try {
        const buffer = await downloadFromS3(doc.fileKey);
        const text = await extractTextContent(
          buffer,
          doc.fileType,
          doc.fileName ?? doc.fileKey,
        );
        if (text && text.trim()) {
          content = text;
          extracted = true;
          await DocumentModel.updateOne(
            { _id: doc._id },
            { $set: { contentText: text } },
          );
        }
      } catch (e) {
        console.error("getDocumentContent extraction failed:", e);
      }
    }

    res.json({ success: true, data: { content, extracted } });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// PATCH INLINE TEXT CONTENT  (Yjs / rich-text editor persistence)
// Owner or CEO only — saves the editor's text back to contentText.
// ─────────────────────────────────────────────────────────────────
export const patchDocumentContent = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { content } = req.body as { content: string };
    if (content === undefined) {
      res.status(400).json({ success: false, message: "content is required" });
      return;
    }

    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    if (!canModify(doc, req.user!.userId, req.user!.role)) {
      res.status(403).json({
        success: false,
        message: "Only the owner or CEO can edit content",
      });
      return;
    }

    doc.contentText = content;
    doc.description = content.slice(0, 500);
    await doc.save();
    await invalidateCache(req.user!.userId);
    await createAuditLog({
      documentId: req.params.id,
      actorId: req.user!.userId,
      action: "edited",
    });
    res.json({
      success: true,
      message: "Content saved",
      data: { document: attachSignedUrls(doc) },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// DELETE DOCUMENT
// Owner or CEO; physically removes the file from disk.
// ─────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────
// TRASH DOCUMENT (soft delete)
// Allowed per documentDeletionPolicy; moves the document to Trash. The physical file is
// left on disk untouched — it's only removed by
// permanentlyDeleteDocument or when Trash is emptied.
// ─────────────────────────────────────────────────────────────────
export const deleteDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    const policy = await buildDeletePolicy(req.user!, [doc]);
    if (!policy.canDelete(doc)) {
      res.status(403).json({ success: false, message: policy.reasonFor(doc) });
      return;
    }

    // $set-only update, not doc.field = x; doc.save() — see the
    // comment on updateDocument above for why: save() validates the
    // entire document, and this exact call is what was 500-ing on
    // legacy records missing an unrelated required field.
    await DocumentModel.findByIdAndUpdate(doc._id, {
      $set: {
        isDeleted: true,
        deletedAt: new Date(),
        deletedBy: new mongoose.Types.ObjectId(req.user!.userId),
      },
    });

    await invalidateCache(req.user!.userId);
    await createAuditLog({
      documentId: req.params.id,
      actorId: req.user!.userId,
      action: "trashed",
    });
    res.json({ success: true, message: "Document moved to Trash" });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// RESTORE DOCUMENT (out of Trash)
// If the document's folder is missing or itself still trashed, the
// document is restored to root instead of resurrecting into a
// dangling/hidden folder.
// ─────────────────────────────────────────────────────────────────
export const restoreDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }
    if (!canModify(doc, req.user!.userId, req.user!.role)) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }
    if (!doc.isDeleted) {
      res.json({
        success: true,
        message: "Document is not in Trash",
        data: { document: attachSignedUrls(doc) },
      });
      return;
    }

    const update: Record<string, unknown> = {
      isDeleted: false,
      deletedAt: null,
      deletedBy: null,
    };
    if (doc.folderId) {
      const parent = await FolderModel.findById(doc.folderId);
      if (!parent || parent.isDeleted) {
        update.folderId = null;
      }
    }

    await DocumentModel.findByIdAndUpdate(doc._id, { $set: update });
    Object.assign(doc, update);

    await invalidateCache(req.user!.userId);
    await createAuditLog({
      documentId: req.params.id,
      actorId: req.user!.userId,
      action: "restored",
    });
    res.json({
      success: true,
      message: "Document restored",
      data: { document: attachSignedUrls(doc) },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// PERMANENTLY DELETE DOCUMENT
// Only allowed once the document is already in Trash — actually
// removes the DB row, its comments, and the file on disk.
// ─────────────────────────────────────────────────────────────────
export const permanentlyDeleteDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }
    const policy = await buildDeletePolicy(req.user!, [doc], {
      permanent: true,
    });
    if (!policy.canDelete(doc)) {
      res.status(403).json({ success: false, message: policy.reasonFor(doc) });
      return;
    }
    if (!doc.isDeleted) {
      res.status(400).json({
        success: false,
        message: "Move the document to Trash before deleting it permanently",
      });
      return;
    }

    if (doc.fileKey) {
      await deleteFromS3(doc.fileKey);
    }

    await doc.deleteOne();
    await CommentModel.deleteMany({ documentId: doc._id });
    await DocumentReadModel.deleteMany({ documentId: doc._id });
    await invalidateCache(req.user!.userId);
    await createAuditLog({
      documentId: req.params.id,
      actorId: req.user!.userId,
      action: "permanently_deleted",
    });
    res.json({ success: true, message: "Document permanently deleted" });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// TOGGLE STAR
// ─────────────────────────────────────────────────────────────────
export const toggleStarDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }
    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }
    const newStarred = !doc.isStarred;
    await DocumentModel.findByIdAndUpdate(doc._id, {
      $set: { isStarred: newStarred },
    });
    doc.isStarred = newStarred;
    await createAuditLog({
      documentId: req.params.id,
      actorId: req.user!.userId,
      action: doc.isStarred ? "starred" : "unstarred",
    });
    res.json({ success: true, data: { document: attachSignedUrls(doc) } });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// COPY / DUPLICATE DOCUMENT
// Anyone with read access can make their own copy (mirrors Drive's
// "Make a copy"). The copy is always owned by the requester, its
// file is physically duplicated on disk, and it starts life outside
// of Trash and unstarred regardless of the original's state.
// ─────────────────────────────────────────────────────────────────
export const copyDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }
    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    const { targetFolderId } = req.body as { targetFolderId?: string | null };
    const destFolderId =
      targetFolderId !== undefined
        ? targetFolderId
          ? new mongoose.Types.ObjectId(targetFolderId)
          : null
        : doc.folderId;

    // Same-folder copies get a "(copy)" suffix so they don't look like
    // the original was just renamed; copies moved to a different
    // folder keep the original name, matching Drive's behavior.
    const movingElsewhere =
      targetFolderId !== undefined &&
      String(targetFolderId || "") !== String(doc.folderId || "");
    const titleOverride = movingElsewhere ? doc.title : `${doc.title} (copy)`;

    const copy = await cloneDocumentRecord(
      doc,
      destFolderId as any,
      req.user!.userId,
      "",
      titleOverride,
    );

    await createAuditLog({
      documentId: String(copy._id),
      actorId: req.user!.userId,
      action: "copied",
      details: { sourceDocumentId: String(doc._id) },
    });
    await invalidateCache(req.user!.userId);

    res.json({
      success: true,
      message: "Document copied",
      data: { document: attachSignedUrls(copy) },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// BULK DELETE DOCUMENTS (moves to Trash)
// Same rule as single delete (see documentDeletionPolicy), applied per-document.
// Items the requester can't modify or that don't exist are skipped
// and reported back in `failed` rather than failing the whole batch —
// a multi-select delete shouldn't abort just because one item in the
// selection belongs to someone else or was already removed.
// ─────────────────────────────────────────────────────────────────
export const bulkDeleteDocuments = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { ids } = req.body as { ids?: string[] };
    if (!Array.isArray(ids) || ids.length === 0) {
      res
        .status(400)
        .json({ success: false, message: "No document ids provided" });
      return;
    }

    const uniqueIds = [...new Set(ids)].filter((id) =>
      mongoose.Types.ObjectId.isValid(id),
    );
    const docs = await DocumentModel.find({ _id: { $in: uniqueIds } });
    const foundIds = new Set(docs.map((d) => String(d._id)));

    const deletedIds: string[] = [];
    const failed: { id: string; reason: "not_found" | "forbidden" }[] = [];
    for (const id of uniqueIds) {
      if (!foundIds.has(id)) failed.push({ id, reason: "not_found" });
    }

    const policy = await buildDeletePolicy(req.user!, docs);
    const now = new Date();
    for (const doc of docs) {
      if (!policy.canDelete(doc)) {
        failed.push({ id: String(doc._id), reason: "forbidden" });
        continue;
      }

      await DocumentModel.findByIdAndUpdate(doc._id, {
        $set: {
          isDeleted: true,
          deletedAt: now,
          deletedBy: new mongoose.Types.ObjectId(req.user!.userId),
        },
      });
      await createAuditLog({
        documentId: String(doc._id),
        actorId: req.user!.userId,
        action: "trashed",
      });
      deletedIds.push(String(doc._id));
    }

    await invalidateCache(req.user!.userId);

    res.json({
      success: true,
      message: `${deletedIds.length} document${deletedIds.length === 1 ? "" : "s"} moved to Trash${
        failed.length ? `, ${failed.length} skipped` : ""
      }`,
      data: { deletedIds, failed },
    });
  } catch (err) {
    next(err);
  }
};

// ═════════════════════════════════════════════════════════════════
// REPLACE FILE (no versioning — old file is deleted, new one takes over)
// ═════════════════════════════════════════════════════════════════
export const replaceFile = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    if (!canModify(doc, req.user!.userId, req.user!.role)) {
      res.status(403).json({
        success: false,
        message: "Only the owner or CEO can replace this file",
      });
      return;
    }

    if (!req.file) {
      res.status(400).json({ success: false, message: "No file provided" });
      return;
    }

    const oldKey = doc.fileKey;
    const newKey = req.file.filename;

    // Point the record at the new file FIRST. The upload middleware has already
    // put the new object in S3, so if anything below fails the old file is
    // still in place and the record still works. (Deleting the old object
    // up-front used to leave a record pointing at a deleted file whenever the
    // text extraction or the save threw.)
    try {
      const fileUrl = getLocalFileUrl(newKey);
      const extracted = await extractTextContent(
        req.file.buffer,
        req.file.mimetype,
        req.file.originalname,
      );

      doc.fileName = req.file.originalname;
      doc.fileKey = newKey;
      doc.fileUrl = fileUrl;
      doc.fileSize = req.file.size;
      doc.fileType = req.file.mimetype;
      doc.modifiedBy = new mongoose.Types.ObjectId(req.user!.userId);
      doc.modifiedAt = new Date();
      if (extracted !== undefined) doc.contentText = extracted;

      // Index bookkeeping for the new file (see services/documentDirectUpload.ts).
      // An ordinary small replace carries no state, which clears any old one.
      const idx = (req.file as any).indexState as
        | "indexed"
        | "pending"
        | "skipped"
        | undefined;
      doc.indexState = idx;
      doc.indexAttempts = 0;
      if (idx === "pending" || idx === "skipped") {
        // The old file's text no longer describes this file.
        doc.contentText = "";
        doc.indexedAt = undefined as any;
      } else if (idx === "indexed") {
        doc.indexedAt = new Date();
      }

      await doc.save();
    } catch (err) {
      // Nothing references the new upload now — don't leave it orphaned.
      await deleteFromS3(newKey);
      throw err;
    }

    // Only now is the old file unreferenced. deleteFromS3 logs rather than
    // throws, so a failed cleanup never fails an otherwise successful replace.
    // Same missing-fileKey guard as deleteDocument above.
    if (oldKey && oldKey !== newKey) {
      await deleteFromS3(oldKey);
    }

    await invalidateCache(req.user!.userId);
    await createAuditLog({
      documentId: req.params.id,
      actorId: req.user!.userId,
      action: "edited",
    });

    res.json({
      success: true,
      message: "File replaced",
      data: { document: attachSignedUrls(doc) },
    });
  } catch (err) {
    next(err);
  }
};

// ═════════════════════════════════════════════════════════════════
// COMMENT CRUD
// Comments are attached to documents. Anyone with document access
// can read and create comments. Only the comment author (or the
// document owner / CEO) can update or delete a comment.
// ═════════════════════════════════════════════════════════════════

// ─────────────────────────────────────────────────────────────────
// CREATE COMMENT
// ─────────────────────────────────────────────────────────────────

export const createComment = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id).select(
      "ownerId supervisorId documentType _id",
    );
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    const { text } = req.body as { text: string };
    if (!text?.trim()) {
      res
        .status(400)
        .json({ success: false, message: "Comment text is required" });
      return;
    }

    const comment = await CommentModel.create({
      documentId: doc._id,
      user: req.user!.userId,
      text: text.trim(),
    });

    const populated = await comment.populate("user", "name email role");
    res.status(201).json({
      success: true,
      message: "Comment added",
      data: { comment: populated },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// LIST COMMENTS
// ─────────────────────────────────────────────────────────────────
export const getComments = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id).select(
      "ownerId supervisorId documentType _id",
    );
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    const comments = await CommentModel.find({ documentId: req.params.id })
      .populate("user", "name email role")
      .sort({ createdAt: 1 });
    res.json({ success: true, data: { comments } });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// UPDATE COMMENT
// Only the comment's author can edit it.
// ─────────────────────────────────────────────────────────────────
export const updateComment = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { commentId } = req.params as { commentId: string };
    const { text } = req.body as { text: string };

    if (!text?.trim()) {
      res
        .status(400)
        .json({ success: false, message: "Comment text is required" });
      return;
    }

    const comment = await CommentModel.findById(commentId);
    if (!comment) {
      res.status(404).json({ success: false, message: "Comment not found" });
      return;
    }

    if (comment.user.toString() !== req.user!.userId) {
      res.status(403).json({
        success: false,
        message: "You can only edit your own comments",
      });
      return;
    }

    comment.text = text.trim();
    await comment.save();

    const populated = await comment.populate("user", "name email role");
    res.json({
      success: true,
      message: "Comment updated",
      data: { comment: populated },
    });
  } catch (err) {
    next(err);
  }
};

// ─────────────────────────────────────────────────────────────────
// DELETE COMMENT
// The comment's author, the document owner, or the CEO can delete.
// ─────────────────────────────────────────────────────────────────
export const deleteComment = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { id, commentId } = req.params as { id: string; commentId: string };
    const comment = await CommentModel.findById(commentId);
    if (!comment) {
      res.status(404).json({ success: false, message: "Comment not found" });
      return;
    }

    const doc = await DocumentModel.findById(id).select("ownerId");
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    const isAuthor = comment.user.toString() === req.user!.userId;
    const isDocOwner = doc.ownerId.toString() === req.user!.userId;
    const isCEO = req.user!.role === "ceo";

    if (!isAuthor && !isDocOwner && !isCEO) {
      res.status(403).json({
        success: false,
        message: "Not authorised to delete this comment",
      });
      return;
    }

    await comment.deleteOne();
    res.json({ success: true, message: "Comment deleted" });
  } catch (err) {
    next(err);
  }
};

// ═════════════════════════════════════════════════════════════════
// PREVIEW, DOWNLOAD, MOVE, ACTIVITY
// ═════════════════════════════════════════════════════════════════

export const previewDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false });
      return;
    }

    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    if (!doc.fileKey) {
      res.status(404).json({ success: false, message: "No file found" });
      return;
    }

    // Previewing a learning material only marks it "opened", not read.
    await markLearningReadQuietly(doc, req.user!.userId);

    const mimeType = doc.fileType;

    // DOCX → HTML via mammoth (no LibreOffice)
    // (.doc is not handled by mammoth — it goes through the office preview below)
    const isDocx = mimeType.includes("wordprocessingml");
    if (isDocx) {
      try {
        const fileBuffer = await downloadFromS3(doc.fileKey);
        const mammoth = await import("mammoth");
        const result = await mammoth.convertToHtml({ buffer: fileBuffer });
        res.json({
          success: true,
          type: "html",
          html: result.value,
          url: buildSignedFileUrl(doc.fileKey),
        });
        return;
      } catch (e) {
        console.error("mammoth failed, falling back:", e);
      }
    }

    // Legacy Word (.doc) and PowerPoint (.ppt/.pptx) → text-only HTML preview
    // (pure JS; no LibreOffice on the serverless runtime). Falls through to the
    // download fallback below if conversion fails.
    const officeName = doc.fileName ?? doc.fileKey;
    if (
      OFFICE_PREVIEW_EXT.test(officeName) &&
      (doc.fileSize ?? 0) <= OFFICE_PREVIEW_MAX_BYTES
    ) {
      try {
        const fileBuffer = await downloadFromS3(doc.fileKey);
        const html = await officeToHtml(fileBuffer, officeName);
        if (html) {
          res.json({
            success: true,
            type: "html",
            html,
            url: buildSignedFileUrl(doc.fileKey),
          });
          return;
        }
      } catch (e) {
        console.error("office preview failed, falling back:", e);
      }
    }

    // Spreadsheets → bounded JSON (browsers can't display them: handing the
    // raw URL to an <iframe> makes the browser download the file instead).
    if (
      isSpreadsheetFile(mimeType, doc.fileName ?? doc.fileKey) &&
      (doc.fileSize ?? 0) <= MAX_SPREADSHEET_PREVIEW_BYTES
    ) {
      try {
        const fileBuffer = await downloadFromS3(doc.fileKey);
        const preview = await buildSpreadsheetPreview(
          fileBuffer,
          doc.fileName ?? doc.fileKey,
        );
        res.json({
          success: true,
          type: "spreadsheet",
          sheets: preview.sheets,
          sheetsTruncated: preview.sheetsTruncated,
          url: buildSignedFileUrl(doc.fileKey),
        });
        return;
      } catch (e) {
        console.error("spreadsheet preview failed, falling back:", e);
      }
    }

    // PDF / images / everything else → return URL for browser rendering
    res.json({
      success: true,
      type: mimeType,
      url: buildSignedFileUrl(doc.fileKey),
    });
  } catch (err) {
    next(err);
  }
};

export const downloadDocument = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }

    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    if (!doc.fileKey) {
      res.status(404).json({ success: false, message: "File not found" });
      return;
    }

    // Nothing was downloaded if the file isn't in storage — so don't log it.
    if (!(await ensureStoredFile(req, res, doc.fileKey))) return;

    await createAuditLog({
      documentId: req.params.id,
      actorId: req.user!.userId,
      action: "downloaded",
    });

    // Downloading a learning material only marks it "opened" (they may read it
    // offline and confirm later) — it does not count as read by itself.
    await markLearningReadQuietly(doc, req.user!.userId, true);

    const url = await getSignedFileUrl(doc.fileKey, {
      filename: doc.fileName,
      expiresInSeconds: 60,
      forceAttachment: true,
    });
    res.redirect(302, url);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /documents/:id/download-status
 *
 * Has the caller already downloaded this document? Lets the UI warn before a
 * repeat download. Based on the "downloaded" audit entries that
 * downloadDocument writes, so it covers every client, not just this browser.
 */
export const getDownloadStatus = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false, message: "Document not found" });
      return;
    }
    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    const filter = {
      documentId: doc._id,
      actorId: new mongoose.Types.ObjectId(req.user!.userId),
      action: "downloaded",
    };
    const [count, last] = await Promise.all([
      AuditLog.countDocuments(filter),
      AuditLog.findOne(filter).sort({ timestamp: -1 }).select("timestamp").lean(),
    ]);

    res.json({
      success: true,
      data: {
        downloaded: count > 0,
        count,
        lastDownloadedAt: last?.timestamp ?? null,
        // A newer file may have replaced the one they downloaded; the UI
        // uses this to avoid nagging when the file has changed since.
        fileModifiedAt: doc.modifiedAt ?? doc.updatedAt,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const moveDocument = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id);
    if (!doc) {
      res.status(404).json({ success: false });
      return;
    }
    if (!canModify(doc, req.user!.userId, req.user!.role)) {
      res.status(403).json({ success: false });
      return;
    }
    await DocumentModel.findByIdAndUpdate(doc._id, {
      $set: { folderId: req.body.targetFolderId || null },
    });
    await invalidateCache(req.user!.userId);
    res.json({ success: true, message: "Document moved" });
    return;
  } catch {
    res.status(500).json({ success: false });
    return;
  }
};

export const getDocumentActivity = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const doc = await DocumentModel.findById(req.params.id).select(
      "ownerId supervisorId documentType",
    );
    if (!doc) {
      res.status(404).json({ success: false });
      return;
    }

    // Same visibility rule as the rest of the document — without this,
    // any authenticated user could read another document's full audit
    // trail (who viewed/edited/downloaded it) just by guessing its ID.
    const access = await canAccess(
      doc as Parameters<typeof canAccess>[0],
      req.user!.userId,
      req.user!.role,
    );
    if (!access) {
      res.status(403).json({ success: false, message: "Access denied" });
      return;
    }

    const logs = await AuditLog.find({ documentId: req.params.id }).sort({
      createdAt: -1,
    });
    res.json({ success: true, data: logs });
    return;
  } catch {
    res.status(500).json({ success: false });
    return;
  }
};