import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/public/cv/route';
import { storageService } from '@/lib/services/storage';
import * as records from '../about-read.service';
import * as preview from '../cv-preview';

afterEach(() => {
  mock.restore();
});

test('CV reader rejects arbitrary file requests before reading the profile or bucket', async () => {
  const read = spyOn(preview, 'previewPage').mockResolvedValue(undefined);
  for (const query of [
    '',
    '?page=0',
    '?page=1&page=2',
    '?page=13',
    '?file=resume.pdf',
    '?page=2&url=x',
  ]) {
    const response = await GET(
      new NextRequest('https://admin.example.invalid/api/v1/public/cv' + query)
    );
    expect(response.status).toBe(400);
  }
  expect(read).not.toHaveBeenCalled();
  for (const key of [
    'about/picture.pdf',
    'https://example.invalid/resumes/name.pdf',
    'resumes/../test.pdf',
    'resumes/test.doc',
    'resumes/name%2Ftest.pdf',
  ]) {
    await expect(storageService.readResume(key)).rejects.toThrow('Invalid resume key');
  }
});

test('an unavailable or changed CV never reuses a stale cached object', async () => {
  const getProfile = spyOn(records, 'getAboutMeRecord').mockResolvedValue(undefined);
  const download = spyOn(storageService, 'readResume').mockRejectedValue(
    new Error('private-key-marker')
  );
  const request = () =>
    GET(new NextRequest('https://admin.example.invalid/api/v1/public/cv?page=1'));
  expect((await request()).status).toBe(404);
  expect(download).not.toHaveBeenCalled();
  getProfile.mockResolvedValue({ resumeUrl: 'resumes/mock.pdf' } as records.AboutMeRecord);
  const results = await Promise.all([request(), request()]);
  for (const result of results) {
    expect(result.status).toBe(503);
    expect(await result.text()).not.toMatch(/private-key-marker|resumes\/mock.pdf/);
  }
  expect(download).toHaveBeenCalledTimes(1);
  expect((await request()).status).toBe(503);
  expect(download).toHaveBeenCalledTimes(2);
});

test('a valid page is private and excluded from indexing', async () => {
  const page = { page: 1, total: 2, image: 'mock-png', text: 'Profile' };
  spyOn(preview, 'previewPage').mockResolvedValue(page);
  const response = await GET(
    new NextRequest('https://admin.example.invalid/api/v1/public/cv?page=1')
  );
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('x-robots-tag')).toBe('noindex');
  expect(await response.json()).toMatchObject({ success: true, data: page });
});
