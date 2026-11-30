/**
 * Paths inside the SharePoint document library, as Graph wants them.
 *
 * No I/O here, so scripts and tests can use it without credentials.
 */

/** One path segment encoded for a Graph "root:/a/b:" address. */
function encodeSegment(segment: string): string {
  // encodeURIComponent leaves ' ( ) ! * alone. A ' is sent once, as %27:
  // doubling it the OData way ('') makes Graph look for a name with two
  // apostrophes, which was tried against the real library and found nothing.
  return encodeURIComponent(segment).replace(/'/g, "%27");
}

/** "Role/Person/CV.pdf" -> "Role/Person/CV.pdf" encoded per segment, no leading slash. */
export function encodeDrivePath(relativePath: string): string {
  return relativePath
    .split(/[\\/]+/)
    .filter((s) => s.length > 0)
    .map(encodeSegment)
    .join("/");
}

/**
 * The path of a synced file relative to the library root, with forward slashes.
 * Returns null when the file is not inside the synced library.
 */
export function libraryRelativePath(libraryRoot: string, absolutePath: string): string | null {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const root = norm(libraryRoot);
  const file = norm(absolutePath);
  if (file.toLowerCase() === root.toLowerCase()) return null;
  if (!file.toLowerCase().startsWith(root.toLowerCase() + "/")) return null;
  return file.slice(root.length + 1);
}

/**
 * A path inside the candidate archive, as a path inside its library.
 *
 * The archive is not a library of its own: it is the folder "05. Daily
 * Operations/Candidate Database" in the Resourcing Library, synced on its own
 * (which is why the synced folder is called "Resourcing - Candidate
 * Database"). SHAREPOINT_ARCHIVE_FOLDER names that folder; everything the app
 * looks up or uploads, including "App uploads" and "Imported (system)", lives
 * under it, so all candidate files sit together.
 */
export function archivePath(relative: string, env: Record<string, string | undefined> = process.env): string {
  const folder = (env.SHAREPOINT_ARCHIVE_FOLDER ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const rel = relative.replace(/\\/g, "/").replace(/^\/+/, "");
  return folder ? `${folder}/${rel}` : rel;
}

/** A folder and file name joined for upload, with characters SharePoint refuses replaced. */
export function safeDriveName(name: string): string {
  // SharePoint rejects " * : < > ? / \ | and names ending in a dot or space.
  return name.replace(/["*:<>?/\\|]/g, "_").replace(/[. ]+$/, "") || "file";
}

/** Graph's simple upload takes up to 4 MB; larger files need an upload session. */
export const SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024;

/** Upload-session chunks must be multiples of 320 KiB. */
export const UPLOAD_CHUNK = 320 * 1024 * 10; // 3.125 MiB
