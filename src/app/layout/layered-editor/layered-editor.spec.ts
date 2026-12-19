import { PDFDocument } from 'pdf-lib';
import { LayeredEditor } from './layered-editor';

describe('LayeredEditor page workflows', () => {
  const createEditor = (): LayeredEditor => new LayeredEditor({ detectChanges: () => undefined } as never);

  async function onePagePdf(): Promise<Uint8Array> {
    const document = await PDFDocument.create();
    document.addPage([612, 792]);
    const saved = await document.save();
    const bytes = new Uint8Array(saved.length);
    bytes.set(saved);
    return bytes;
  }

  it('inserts a blank page before the selected page and returns valid PDF bytes', async () => {
    const editor = createEditor();
    const state = editor as unknown as { sourceBytes: Uint8Array; document: { numPages: number } };
    state.sourceBytes = await onePagePdf();
    state.document = { numPages: 1 };
    editor.pageCount = 1;
    editor.pageNumber = 1;
    editor.pageSize = { width: 612, height: 792 };
    (editor as unknown as { getPdfJsRuntime: () => Promise<unknown> }).getPdfJsRuntime = async () => ({
      getDocument: ({ data }: { data: Uint8Array }) => ({
        promise: PDFDocument.load(data).then(document => ({ numPages: document.getPageCount() })),
        destroy: async () => undefined,
      }),
    });
    (editor as unknown as { renderCurrentPage: () => Promise<void> }).renderCurrentPage = async () => undefined;
    (editor as unknown as { renderPageThumbnails: () => Promise<void> }).renderPageThumbnails = async () => undefined;

    await editor.insertBlankPage();

    const result = await PDFDocument.load(state.sourceBytes);
    expect(editor.pageNumber).toBe(1);
    expect(result.getPageCount()).toBe(2);
    expect(result.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(editor.status).toContain('Blank page inserted');

  });

  it('routes the blank-page tool action to the layered page workflow', () => {
    const editor = createEditor();
    let inserted = false;
    (editor as unknown as { insertBlankPage: () => void }).insertBlankPage = () => { inserted = true; };

    editor.runTool('insertBlankPage');

    expect(inserted).toBe(true);
  });

  it('exports a valid PDF from the current layered document', async () => {
    const editor = createEditor();
    const state = editor as unknown as {
      sourceBytes: Uint8Array;
      document: { numPages: number; getPage: (page: number) => Promise<unknown> };
      buildEditedPdfBytes: () => Promise<Uint8Array>;
    };
    state.sourceBytes = await onePagePdf();
    state.document = {
      numPages: 1,
      getPage: async () => ({
        rotate: 0,
        getViewport: () => ({ convertToPdfPoint: (x: number, y: number) => [x, 792 - y] }),
      }),
    };
    editor.pageCount = 1;
    editor.pageSize = { width: 612, height: 792 };

    const bytes = await state.buildEditedPdfBytes();
    const output = await PDFDocument.load(bytes);

    expect(output.getPageCount()).toBe(1);
    expect(output.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
  });

  it('navigates to a page selected from the thumbnail rail', async () => {
    const editor = createEditor();
    (editor as unknown as { document: { numPages: number } }).document = { numPages: 3 };
    editor.pageCount = 3;
    editor.pageNumber = 1;
    let rendered = false;
    (editor as unknown as { renderCurrentPage: () => Promise<void> }).renderCurrentPage = async () => { rendered = true; };

    await editor.goToPage(3);

    expect(editor.pageNumber).toBe(3);
    expect(rendered).toBe(true);
  });

  it('keeps the text editor box stable when selected', () => {
    const editor = createEditor();
    const run = { id: 'run-1', fontSize: 12, height: 30 } as never;
    editor.selectedRunId = 'run-1';

    expect(editor.textEditorHeight(run)).toBe(30);
  });

  it('uses high-confidence OCR geometry while retaining PDF.js text styling', () => {
    const editor = createEditor();
    const native = {
      id: 'native-1', page: 1, text: 'Invoice 42', originalText: 'Invoice 42',
      x: 10, y: 20, originalX: 10, originalY: 20, width: 60, originalWidth: 60,
      height: 12, originalHeight: 12, fontSize: 12, originalFontSize: 12,
      fontFamily: 'g_d0_f2', originalFontFamily: 'g_d0_f2', color: '#123456', originalColor: '#123456',
      backgroundColor: '#ffffff', originalBackgroundColor: '#ffffff', bold: true, originalBold: true,
      italic: false, originalItalic: false, textAlign: 'left' as const, originalTextAlign: 'left' as const,
    };
    const ocr = { ...native, id: 'ocr-1', x: 11, y: 21, width: 64, height: 13, ocrConfidence: 96 };
    const reconcile = (editor as unknown as {
      reconcilePdfTextAndOcr: (nativeRuns: typeof native[], ocrRuns: typeof ocr[]) => {
        runs: typeof native[]; source: string; refined: boolean;
      };
    }).reconcilePdfTextAndOcr;

    const result = reconcile.call(editor, [native], [ocr]);

    expect(result.source).toBe('native');
    expect(result.refined).toBe(true);
    expect(result.runs[0].x).toBe(11);
    expect(result.runs[0].fontFamily).toBe('g_d0_f2');
    expect(result.runs[0].color).toBe('#123456');
  });
});
