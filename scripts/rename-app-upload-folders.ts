/**
 * Rename the candidate folders under "App uploads" from the candidate's id to
 * "<name> (<short id>)", the form new uploads now use.
 *
 *   npx tsx --conditions=react-server scripts/rename-app-upload-folders.ts           # dry run
 *   npx tsx --conditions=react-server scripts/rename-app-upload-folders.ts --apply   # rename
 *
 * A folder is renamed in place, so its files keep their SharePoint ids and
 * every link the app stores to them goes on working. Only folders named after
 * a candidate id are touched; one whose candidate no longer exists (deleted in
 * the app) is listed and left alone. Reads .env.local (never printed).
 */
import fs from "node:fs";
import path from "node:path";

function loadEnv() {
  const file = path.resolve(".env.local");
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function main() {
  loadEnv();
  const apply = process.argv.includes("--apply");
  const { candidateDriveId, listChildFolders, renameItem } = await import("@/lib/sharepoint/graph");
  const { appUploadFolderName, archivePath } = await import("@/lib/sharepoint/paths");
  const { createClient } = await import("@supabase/supabase-js");
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

  const driveId = candidateDriveId();
  const root = archivePath("App uploads");
  const folders = await listChildFolders(driveId, root);
  const byId = folders.filter((f) => UUID_RE.test(f.name));
  console.log(`${folders.length} folder(s) in "${root}", ${byId.length} named by candidate id.`);
  if (byId.length === 0) return;

  const { data, error } = await db.from("candidates").select("id, full_name").in("id", byId.map((f) => f.name));
  if (error) throw error;
  const names = new Map((data ?? []).map((c) => [c.id as string, c.full_name as string]));
  const taken = new Set(folders.map((f) => f.name.toLowerCase()));

  let renamed = 0;
  for (const f of byId) {
    const fullName = names.get(f.name.toLowerCase()) ?? names.get(f.name);
    if (!fullName) {
      console.log(`  leave  ${f.name}  (no candidate with this id: deleted in the app)`);
      continue;
    }
    const target = appUploadFolderName(fullName, f.name);
    if (taken.has(target.toLowerCase())) {
      console.log(`  leave  ${f.name}  ("${target}" already exists)`);
      continue;
    }
    console.log(`  ${apply ? "rename" : "would rename"}  ${f.name}  ->  ${target}`);
    if (apply) {
      await renameItem(driveId, f.id, target);
      taken.add(target.toLowerCase());
      renamed++;
    }
  }
  console.log(apply ? `Renamed ${renamed} folder(s).` : "Dry run. Nothing was changed. Re-run with --apply to rename.");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
