import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { candidateDriveId, getItem, isSharePointConfigured, uploadFile } from "@/lib/sharepoint/graph";
import { contentTypeFor } from "@/lib/candidate-files";
import { appUploadFolderName, archivePath, pathFromParentReference } from "@/lib/sharepoint/paths";

/**
 * Where a file uploaded through the app is kept.
 *
 * With SharePoint configured, uploads go into the candidate archive library
 * under "App uploads/<name> (<short id>)/", e.g. "App uploads/Thabo Nkosi
 * (4ddd8d5e)/", next to the files the archive import links to, so the library
 * holds every candidate document and people can find a candidate's folder by
 * name. Without it (local development, or before the Microsoft app is set up)
 * they go to the private cvs bucket as before.
 */

export const APP_UPLOADS_FOLDER = "App uploads";
const BUCKET = "cvs";

export type StoredFile =
  | { kind: "drive"; driveId: string; itemId: string }
  | { kind: "storage"; path: string };

/** The person a file belongs to: their id, and their name for the folder. */
export interface FileOwner {
  id: string;
  fullName: string | null;
}

export async function storeCandidateFile(
  file: File,
  owner: FileOwner,
  storagePath: string,
  contentType?: string,
): Promise<StoredFile> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const type = contentType || file.type || contentTypeFor(file.name);
  if (isSharePointConfigured()) {
    const driveId = candidateDriveId();
    const folder = await uploadFolderFor(driveId, owner);
    const item = await uploadFile(driveId, folder, file.name, bytes, type);
    return { kind: "drive", driveId, itemId: item.id };
  }
  const { error } = await createAdminClient().storage.from(BUCKET).upload(storagePath, Buffer.from(bytes), {
    contentType: type,
    upsert: false,
  });
  if (error) throw new Error(`Upload failed: ${error.message}`);
  return { kind: "storage", path: storagePath };
}

/**
 * The person's folder under "App uploads". A folder they already have there is
 * used again, so a later upload lands beside the earlier ones even after their
 * name was corrected; otherwise a new one is named "<name> (<short id>)".
 */
async function uploadFolderFor(driveId: string, owner: FileOwner): Promise<string> {
  const appRoot = archivePath(APP_UPLOADS_FOLDER);
  const existing = await existingAppUploadFolder(driveId, owner.id, appRoot).catch(() => null);
  return existing ?? `${appRoot}/${appUploadFolderName(owner.fullName, owner.id)}`;
}

async function existingAppUploadFolder(driveId: string, candidateId: string, appRoot: string): Promise<string | null> {
  const admin = createAdminClient();
  const [{ data: candidate }, { data: attachments }] = await Promise.all([
    admin.from("candidates").select("cv_drive_item_id").eq("id", candidateId).maybeSingle(),
    admin.from("candidate_attachments").select("drive_item_id").eq("candidate_id", candidateId).not("drive_item_id", "is", null),
  ]);
  const itemIds = [candidate?.cv_drive_item_id, ...(attachments ?? []).map((a) => a.drive_item_id)].filter(
    (id): id is string => Boolean(id),
  );
  const prefix = `${appRoot}/`.toLowerCase();
  for (const itemId of itemIds) {
    const item = await getItem(driveId, itemId);
    const parent = pathFromParentReference(item?.parentReference?.path);
    // Only a folder of the person's own under App uploads; an archive file's
    // folder (a role folder) is the archive's, not somewhere to add uploads.
    if (parent && parent.toLowerCase().startsWith(prefix) && !parent.slice(prefix.length).includes("/")) return parent;
  }
  return null;
}

/** Undo a store whose database row then failed. SharePoint files are left: the app never deletes from the library. */
export async function discardStoredFile(stored: StoredFile): Promise<void> {
  if (stored.kind === "storage") await createAdminClient().storage.from(BUCKET).remove([stored.path]);
}
