// Exercise exactly the PDF.js worker and native canvas that ship in the Node
// image. Server externals are given a hashed alias by Next's standalone build.
import assert from 'node:assert/strict';
import { log } from 'node:console';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TextEncoder } from 'node:util';

const output = resolve('.next/standalone/.next');
const alias = readdirSync(resolve(output, 'node_modules')).find((name) =>
  /^pdf-parse-[a-f0-9]+$/.test(name)
);
assert(alias, 'Missing standalone pdf-parse alias');
const dir = resolve(output, 'node_modules', alias);
const manifest = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
const entry = manifest.exports['.'].import.default;
const { PDFParse } = await import(pathToFileURL(resolve(dir, entry)));

const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 96 96] /Resources << >> /Contents 4 0 R >>',
  '<< /Length 0 >>\nstream\n\nendstream',
];
let pdf = '%PDF-1.4\n';
const offsets = objects.map((value, i) => {
  const offset = String(pdf.length).padStart(10, '0');
  pdf += i + 1 + ' 0 obj\n' + value + '\nendobj\n';
  return offset + ' 00000 n \n';
});
const xref = pdf.length;
pdf +=
  'xref\n0 5\n0000000000 65535 f \n' +
  offsets.join('') +
  'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n' +
  xref +
  '\n%%EOF';
const parser = new PDFParse({ data: new TextEncoder().encode(pdf), isEvalSupported: false });
try {
  const { pages } = await parser.getScreenshot({ desiredWidth: 96, imageDataUrl: false });
  assert.equal(pages.length, 1);
  assert.deepEqual([...pages[0].data.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  log('Standalone CV preview rendered.');
} finally {
  await parser.destroy();
}
