import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { textItemsToLines, type PdfTextItem } from './text-items-to-lines';

GlobalWorkerOptions.workerSrc = workerUrl;

/**
 * Extract text from a PDF file in the browser.
 * Returns one array of lines per page. Nothing is uploaded.
 */
export async function extractPdfLines(file: File, signal?: AbortSignal, onPage?: (page: number, total: number) => void): Promise<string[][]> {
  const data = new Uint8Array(await file.arrayBuffer());
  signal?.throwIfAborted();
  const task = getDocument({ data });
  let destruction: Promise<void> | undefined;
  const destroy = () => { destruction ??= task.destroy(); return destruction; };
  const stop = () => { void destroy().catch(() => {}); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 40) {
      throw new Error('This PDF has too many pages. Try a statement with 40 pages or fewer.');
    }
    const pages: string[][] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      signal?.throwIfAborted();
      onPage?.(pageNumber, pdf.numPages);
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const items: PdfTextItem[] = [];
      for (const item of content.items) {
        if (!('str' in item)) {
          continue;
        }
        items.push({
          str: item.str,
          dir: item.dir,
          hasEOL: item.hasEOL,
          transform: numericTransform(item.transform),
        });
      }
      pages.push(textItemsToLines(items));
    }
    return pages;
  } finally {
    signal?.removeEventListener('abort', stop);
    await destroy();
  }
}

function numericTransform(transform: readonly unknown[]): number[] | undefined {
  const numbers: number[] = [];
  for (const value of transform) {
    if (typeof value !== 'number') {
      return undefined;
    }
    numbers.push(value);
  }
  return numbers;
}
