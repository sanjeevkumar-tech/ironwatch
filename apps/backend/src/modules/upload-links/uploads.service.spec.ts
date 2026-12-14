import express from 'express';
import request from 'supertest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { UploadsService } from './uploads.service';
import {
  FIRMWARE_EXTENSIONS,
  VIRTUAL_MEDIA_EXTENSIONS,
  extensionFilter,
  removeUploadFile,
  signedUploadPath,
  storedName,
  uploadDir,
  uploadSignature,
} from '../../common/utils/upload-files';

describe('Upload downloads for BMCs (IW-AUD-025)', () => {
  let root: string;
  let cwd: jest.SpyInstance;
  const ISO = '3f1c2a9e-0b7d-4c55-9a1e-6d2f8b4c7e10.iso';
  const FW = '9a8b7c6d-1e2f-4a3b-8c9d-0e1f2a3b4c5d.bin';
  let mountedPaths: string[];
  let runningPaths: string[];

  const prisma = {
    virtualMediaMount: {
      count: jest.fn(async ({ where }: { where: { media: { filePath: string } } }) => (mountedPaths.includes(where.media.filePath) ? 1 : 0)),
    },
    firmwareUpdate: {
      count: jest.fn(async ({ where }: { where: { filePath: string } }) => (runningPaths.includes(where.filePath) ? 1 : 0)),
    },
  };
  const app = express();
  app.use('/uploads', new UploadsService(prisma as never).middleware());

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'iw-uploads-'));
    cwd = jest.spyOn(process, 'cwd').mockReturnValue(root);
    for (const kind of ['virtual-media', 'firmware'] as const) mkdirSync(uploadDir(kind), { recursive: true });
    writeFileSync(join(uploadDir('virtual-media'), ISO), 'ISO-BYTES-0123456789');
    writeFileSync(join(uploadDir('firmware'), FW), 'FIRMWARE');
  });
  afterAll(() => {
    cwd.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    mountedPaths = [join(uploadDir('virtual-media'), ISO)];
    runningPaths = [join(uploadDir('firmware'), FW)];
  });

  it('serves a mounted image on its signed link, as a download', async () => {
    const res = await request(app).get(signedUploadPath('virtual-media', join(uploadDir('virtual-media'), ISO)));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toBe(`attachment; filename="${ISO}"`);
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(res.body).toString()).toBe('ISO-BYTES-0123456789');
  });

  it('answers range requests (BMCs read ISOs in pieces)', async () => {
    const res = await request(app).get(signedUploadPath('virtual-media', ISO)).set('Range', 'bytes=0-8');
    expect(res.status).toBe(206);
    expect(Buffer.from(res.body).toString()).toBe('ISO-BYTES');
  });

  it('serves firmware only while its update runs', async () => {
    const link = signedUploadPath('firmware', FW);
    expect((await request(app).get(link)).status).toBe(200);
    runningPaths = [];
    expect((await request(app).get(link)).status).toBe(404);
  });

  it('refuses the old unsigned URL', async () => {
    expect((await request(app).get(`/uploads/virtual-media/${ISO}`)).status).toBe(404);
  });

  it('refuses a wrong signature or a signature of another file', async () => {
    const other = uploadSignature('virtual-media', 'other.iso');
    expect((await request(app).get(`/uploads/virtual-media/${other}/${ISO}`)).status).toBe(404);
    const fwSig = uploadSignature('firmware', ISO); // right name, other kind
    expect((await request(app).get(`/uploads/virtual-media/${fwSig}/${ISO}`)).status).toBe(404);
  });

  it('refuses a signed link once the image is unmounted', async () => {
    mountedPaths = [];
    expect((await request(app).get(signedUploadPath('virtual-media', ISO))).status).toBe(404);
  });

  it('refuses path tricks and other methods', async () => {
    const sig = uploadSignature('virtual-media', '..');
    expect((await request(app).get(`/uploads/virtual-media/${sig}/%2e%2e`)).status).toBe(404);
    expect((await request(app).get(`/uploads/virtual-media/${sig}/..%2Ffirmware%2F${FW}`)).status).toBe(404);
    expect((await request(app).post(signedUploadPath('virtual-media', ISO))).status).toBe(404);
    expect((await request(app).get('/uploads/')).status).toBe(404);
  });

  it('stores files under a random name and takes only image extensions', () => {
    expect(storedName('Ubuntu 24.04.ISO')).toMatch(/^[0-9a-f-]{36}\.iso$/);
    const take = (list: string[], name: string) => {
      let accepted = false;
      extensionFilter(list)(null, { originalname: name }, (_e, ok) => (accepted = ok));
      return accepted;
    };
    expect(take(VIRTUAL_MEDIA_EXTENSIONS, 'install.iso')).toBe(true);
    expect(take(VIRTUAL_MEDIA_EXTENSIONS, 'page.html')).toBe(false);
    expect(take(FIRMWARE_EXTENSIONS, 'BMC_1.2.3.BIN')).toBe(true);
    expect(take(FIRMWARE_EXTENSIONS, 'x.svg')).toBe(false);
    expect(take(FIRMWARE_EXTENSIONS, 'x.html')).toBe(false);
  });

  it('deletes only files inside the upload folder', async () => {
    const outside = join(root, 'keep.txt');
    writeFileSync(outside, 'x');
    await removeUploadFile('virtual-media', outside);
    await removeUploadFile('virtual-media', join(uploadDir('virtual-media'), '..', 'keep.txt'));
    expect(existsSync(outside)).toBe(true);
    const gone = join(uploadDir('virtual-media'), 'old.iso');
    writeFileSync(gone, 'x');
    await removeUploadFile('virtual-media', gone);
    expect(existsSync(gone)).toBe(false);
  });
});
