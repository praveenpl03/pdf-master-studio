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

    let received: { bytes: Uint8Array; pageNumber?: number } | undefined;
    editor.receiveToolDocument = async event => {
      received = event;
      const updated = await PDFDocument.load(event.bytes);
      state.sourceBytes = new Uint8Array(event.bytes);
      state.document = { numPages: updated.getPageCount() };
      editor.pageCount = updated.getPageCount();
    };

    await editor.insertBlankPage();

    expect(received).toBeTruthy();
    expect(received?.pageNumber).toBe(1);
    const result = await PDFDocument.load(received!.bytes);
    expect(result.getPageCount()).toBe(2);
    expect(result.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(editor.status).toContain('Blank page inserted');

    const prepareAction = editor as unknown as { prepareToolAction: () => Promise<{ bytes?: Uint8Array }> };
    const followup = await prepareAction.prepareToolAction();
    expect(followup.bytes).toBeTruthy();
    expect((await PDFDocument.load(followup.bytes!)).getPageCount()).toBe(2);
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

  it('keeps the selected text editor box close to the font size', () => {
    const editor = createEditor();
    const run = { id: 'run-1', fontSize: 12, height: 30 } as never;
    editor.selectedRunId = 'run-1';

    expect(editor.textEditorHeight(run)).toBeCloseTo(12 * 1.08);
  });
});
