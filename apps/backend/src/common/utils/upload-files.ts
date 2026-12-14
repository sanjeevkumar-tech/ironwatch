import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { unlink } from 'fs/promises';
import { basename, extname, join, sep } from 'path';
import { diskStorage, type StorageEngine } from 'multer';

/**
 * Firmware and virtual-media images (IW-AUD-025). BMCs download them anonymously over HTTP, so a
 * download link carries an HMAC of the file name and only works while the file is in use (a mount or
 * a running update). Files get random names, only image extensions are taken, and every response is
 * a download (octet-stream, attachment, sandbox CSP), never a page on the IronWatch origin.
 */
export type UploadKind = 'firmware' | 'virtual-media';

export const VIRTUAL_MEDIA_EXTENSIONS = ['.iso', '.img', '.vmdk'];

/** Firmware packages of the vendors IronWatch manages (Dell DUP .exe, HPE .fwpkg, Lenovo .uxz, AMI .ima, ...). */
export const FIRMWARE_EXTENSIONS = [
  '.bin', '.img', '.ima', '.rom', '.fd', '.cap', '.efi', '.hpm', '.fw', '.fwpkg', '.flash', '.signed',
  '.pldm', '.uxz', '.upd', '.d9', '.exe', '.pkg', '.zip', '.tar', '.tgz', '.gz',
];

export function uploadDir(kind: UploadKind): string {
  return join(process.cwd(), 'uploads', kind);
}

/** Name on disk: a random UUID plus the (lower-case) extension of the uploaded file. */
export function storedName(originalName: string): string {
  return `${randomUUID()}${extname(originalName).toLowerCase()}`;
}

export function uploadStorage(kind: UploadKind): StorageEngine {
  return diskStorage({
    destination: uploadDir(kind),
    filename: (_req, file, cb) => cb(null, storedName(file.originalname)),
  });
}

/** Multer fileFilter: skips (does not store) a file whose extension is not on the list. */
export function extensionFilter(allowed: string[]) {
  return (_req: unknown, file: { originalname: string }, cb: (error: Error | null, accept: boolean) => void) =>
    cb(null, allowed.includes(extname(file.originalname).toLowerCase()));
}

function signingKey(): Buffer {
  // JWT_SECRET is checked for strength at startup in production (main.secrets.ts)
  const secret = process.env.JWT_SECRET || 'nexusbmc-jwt-secret-change-in-production';
  return createHmac('sha256', secret).update('ironwatch-upload-links-v1').digest();
}

export function uploadSignature(kind: UploadKind, name: string): string {
  return createHmac('sha256', signingKey()).update(`${kind}/${name}`).digest('base64url');
}

export function verifyUploadSignature(kind: UploadKind, name: string, signature: string): boolean {
  const want = Buffer.from(uploadSignature(kind, name));
  const got = Buffer.from(signature);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Path the BMC downloads from: /uploads/<kind>/<signature>/<file name>. The signature sits in the
 * path, not the query, because some BMCs require the image URL to end in ".iso".
 */
export function signedUploadPath(kind: UploadKind, filePath: string): string {
  const name = basename(filePath);
  return `/uploads/${kind}/${uploadSignature(kind, name)}/${encodeURIComponent(name)}`;
}

/** Deletes a stored upload. Only files inside that kind's upload folder; a missing file is fine. */
export async function removeUploadFile(kind: UploadKind, filePath: string | null | undefined): Promise<void> {
  if (!filePath) return;
  const dir = uploadDir(kind);
  if (!filePath.startsWith(dir + sep) || basename(filePath) !== filePath.slice(dir.length + 1)) return;
  await unlink(filePath).catch(() => undefined);
}
