/**
 * Upload backup files to the "DB Backups" Google Shared Drive as a service account.
 *
 * Run with plain `node` (Node 22+): node scripts/backup/upload-to-drive.mjs <file>...
 * Each file keeps its own name in Drive.
 * Env: GOOGLE_BACKUP_SA_KEY (the service account's JSON key), BACKUP_DRIVE_ID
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
 * Resumable upload (works for files of any size) into the root of a Shared Drive. The file is
 * streamed from disk, never held in memory. Throws unless Drive reports the same byte count.
 */
async function uploadToSharedDrive({ accessToken, driveId, filePath, name }) {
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
      body: JSON.stringify({ name, parents: [driveId] }),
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

const rawKey = process.env.GOOGLE_BACKUP_SA_KEY;
const driveId = process.env.BACKUP_DRIVE_ID;
const files = process.argv.slice(2);

if (!rawKey || !driveId || files.length === 0) {
  console.error(
    "Usage: GOOGLE_BACKUP_SA_KEY=… BACKUP_DRIVE_ID=… node scripts/backup/upload-to-drive.mjs <file>...",
  );
  process.exit(2);
}

const accessToken = await getAccessToken(JSON.parse(rawKey));
for (const filePath of files) {
  const uploaded = await uploadToSharedDrive({
    accessToken,
    driveId,
    filePath,
    name: basename(filePath),
  });
  console.log(
    `Uploaded ${uploaded.name}: ${(uploaded.size / 1e6).toFixed(1)} MB (Drive id ${uploaded.id}).`,
  );
}
