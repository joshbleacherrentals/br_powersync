/**
 * Upload backup files into one day's folder of the "DB Backups" Google Shared Drive, as a
 * service account.
 *
 * Run with plain `node` (Node 22+): node scripts/backup/upload-to-drive.mjs <file>...
 * Each file keeps its own name. The folder (BACKUP_FOLDER, YYYY-MM-DD) is created when missing.
 * Env: GOOGLE_BACKUP_SA_KEY (the service account's JSON key), BACKUP_DRIVE_ID, BACKUP_FOLDER
 *
 * This script never deletes anything: only bleacher_rentals' nightly job trashes old folders.
 *
 * Node built-ins only, on purpose: the backup job never installs packages, so no third-party
 * code runs while the service account key is loaded.
 * Adapted from bleacher_rentals: src/features/dbBackup/googleDrive.ts.
 */
import { createSign } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { basename } from "node:path";
import { Readable } from "node:stream";

const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
// Full Drive scope: drive.file cannot add a file to a folder the app did not create. The service
// account can only reach what it was added to (the backup Shared Drive, as Contributor).
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";

function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/** A signed JWT the service account trades for an access token (RFC 7523). */
function createServiceAccountJwt(key, nowSeconds) {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: key.client_email,
      scope: DRIVE_SCOPE,
      aud: key.token_uri ?? DEFAULT_TOKEN_URI,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = base64url(signer.sign(key.private_key));
  return `${header}.${claims}.${signature}`;
}

async function getAccessToken(key) {
  const res = await fetch(key.token_uri ?? DEFAULT_TOKEN_URI, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: createServiceAccountJwt(key, Math.floor(Date.now() / 1000)),
    }).toString(),
  });
  if (!res.ok) throw new Error(`Google token request failed: ${res.status} ${await res.text()}`);
  const body = await res.json();
  if (!body.access_token) throw new Error("Google token response had no access_token.");
  return body.access_token;
}

/**
 * Resumable upload (works for files of any size) into a folder of a Shared Drive. The file is
 * streamed from disk, never held in memory. Throws unless Drive reports the same byte count.
 */
async function uploadToSharedDrive({ accessToken, parentId, filePath, name }) {
  const size = statSync(filePath).size;

  const start = await fetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(size),
      },
      body: JSON.stringify({ name, parents: [parentId] }),
    },
  );
  if (!start.ok) throw new Error(`Drive upload start failed: ${start.status} ${await start.text()}`);
  const sessionUrl = start.headers.get("location");
  if (!sessionUrl) throw new Error("Drive upload start returned no session URL.");

  const put = await fetch(sessionUrl, {
    method: "PUT",
    headers: { "Content-Length": String(size), "Content-Type": "application/octet-stream" },
    body: Readable.toWeb(createReadStream(filePath)),
    duplex: "half", // Node's fetch needs this to stream a request body
  });
  if (!put.ok) throw new Error(`Drive upload failed: ${put.status} ${await put.text()}`);

  const uploaded = await put.json();
  const uploadedSize = Number(uploaded.size);
  if (uploadedSize !== size) {
    throw new Error(`Drive stored ${uploaded.size} bytes of ${name}, expected ${size}.`);
  }
  return { id: uploaded.id, name: uploaded.name, size: uploadedSize };
}

// ── Day folders ──────────────────────────────────────────────────────────────────────────────
//
// Every backup lands in a folder named after its day (YYYY-MM-DD, America/Toronto) at the root of
// the Shared Drive: the app, br_driver and br_powersync all write into the same day's folder.

const FOLDER_MIME = "application/vnd.google-apps.folder";
const DAY_FOLDER = /^(\d{4})-(\d{2})-(\d{2})$/;

function driveQueryUrl(driveId, q) {
  const params = new URLSearchParams({
    q,
    corpora: "drive",
    driveId,
    includeItemsFromAllDrives: "true",
    supportsAllDrives: "true",
    fields: "nextPageToken,files(id,name)",
    pageSize: "1000",
  });
  return `https://www.googleapis.com/drive/v3/files?${params}`;
}

async function listRootFolders(accessToken, driveId, extraQuery) {
  const q = `'${driveId}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false${extraQuery}`;
  const files = [];
  let pageToken = "";
  do {
    const url =
      driveQueryUrl(driveId, q) + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
    const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new Error(`Drive folder list failed: ${res.status} ${await res.text()}`);
    const body = await res.json();
    files.push(...body.files);
    pageToken = body.nextPageToken ?? "";
  } while (pageToken);
  return files;
}

/** The id of the folder named `name` at the root of the Shared Drive, created when missing. */
async function findOrCreateDayFolder({ accessToken, driveId, name }) {
  if (!DAY_FOLDER.test(name)) throw new Error(`Not a day folder name: ${name}`);
  const existing = await listRootFolders(accessToken, driveId, ` and name = '${name}'`);
  if (existing.length > 0) return existing[0].id;

  const res = await fetch(
    "https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [driveId] }),
    },
  );
  if (!res.ok) throw new Error(`Drive folder create failed: ${res.status} ${await res.text()}`);
  return (await res.json()).id;
}

const rawKey = process.env.GOOGLE_BACKUP_SA_KEY;
const driveId = process.env.BACKUP_DRIVE_ID;
const folder = process.env.BACKUP_FOLDER;
const files = process.argv.slice(2);

if (!rawKey || !driveId || !folder || files.length === 0) {
  console.error(
    "Usage: GOOGLE_BACKUP_SA_KEY=… BACKUP_DRIVE_ID=… BACKUP_FOLDER=YYYY-MM-DD node scripts/backup/upload-to-drive.mjs <file>...",
  );
  process.exit(2);
}

const accessToken = await getAccessToken(JSON.parse(rawKey));
const parentId = await findOrCreateDayFolder({ accessToken, driveId, name: folder });
for (const filePath of files) {
  const uploaded = await uploadToSharedDrive({
    accessToken,
    parentId,
    filePath,
    name: basename(filePath),
  });
  console.log(
    `Uploaded ${folder}/${uploaded.name}: ${(uploaded.size / 1e6).toFixed(1)} MB (Drive id ${uploaded.id}).`,
  );
}
