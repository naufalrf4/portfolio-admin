import { normalizeStoredAssetValue, storageService } from '@/lib/services/storage';
import { getAboutMeRecord } from './about-read.service';

const maxPages = 12;
export type CvPage = { page: number; total: number; image: string; text: string };

// Keep a single bounded in-memory preview. Admin assigns a new object key on
// each upload. Concurrent requests for the same version share the renderer.
let preview: { key: string; value: Promise<CvPage[]> } | undefined;

export async function renderResume(data: Uint8Array) {
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({ data, isEvalSupported: false });
  try {
    const { total, pages } = await parser.getInfo({ parsePageInfo: true });
    if (!total || total > maxPages || pages.length !== total) throw new Error('Invalid page count');
    const result: CvPage[] = [];
    let size = 0;
    for (const { pageNumber: page, width, height } of pages) {
      if (!(width > 0 && height > 0 && height / width < 2.5 && width / height < 2.5))
        throw new Error('Invalid page size');
      const options = { partial: [page] };
      const {
        pages: [picture],
      } = await parser.getScreenshot({ ...options, desiredWidth: 1440, imageDataUrl: false });
      const {
        pages: [content],
      } = await parser.getText(options);
      const image = Buffer.from(picture.data).toString('base64');
      size += image.length;
      if (size > 12_000_000 || image.length > 3_000_000) throw new Error('Preview too large');
      result.push({ page, total, image, text: content.text.trim().slice(0, 20000) });
    }
    return result;
  } finally {
    await parser.destroy();
  }
}

export async function previewPage(page: number) {
  const key = normalizeStoredAssetValue((await getAboutMeRecord())?.resumeUrl);
  if (!key) {
    preview = undefined;
    return;
  }
  if (preview?.key !== key) {
    const value = storageService.readResume(key).then(renderResume);
    preview = { key, value };
    value.catch(() => {
      if (preview?.value === value) preview = undefined;
    });
  }
  return (await preview.value)[page - 1];
}
