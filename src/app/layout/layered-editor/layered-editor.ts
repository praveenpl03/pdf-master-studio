import { CommonModule } from '@angular/common';
import { ChangeDetectorRef, Component, ElementRef, HostListener, OnDestroy, QueryList, ViewChild, ViewChildren } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type * as pdfjsLib from 'pdfjs-dist';
import { degrees, PDFDocument, rgb, type PDFFont } from 'pdf-lib';
import * as fontkit from '@pdf-lib/fontkit';
import { getColorSync, getPaletteSync } from 'colorthief';
import { OcrService } from '../services/pdf-ocr.service';
import { GoogleFontItem, GoogleFontService } from '../mainscreen/fonts/font-catalog';
import { LanguagePickerComponent, MenuLabel, MenuTranslationResult } from '../language-picker/language-picker';
import { LayeredToolboxBridge } from './layered-toolbox-bridge';

interface EditableTextRun {
  id: string;
  page: number;
  text: string;
  originalText: string;
  x: number;
  y: number;
  originalX: number;
  originalY: number;
  width: number;
  originalWidth: number;
  height: number;
  originalHeight: number;
  fontSize: number;
  originalFontSize: number;
  /** PDF font descriptor name; fontFamily is the browser face used for rendering. */
  sourceFontName?: string;
  /** PDF.js common-object ID used to retrieve the original embedded font program for export. */
  sourcePdfFontId?: string;
  /** Font ascent/descent are ratios of fontSize, retained to keep the PDF baseline aligned. */
  baselineAscent?: number;
  baselineDescent?: number;
  lineHeight?: number;
  fontFamily: string;
  originalFontFamily: string;
  sourceBold?: boolean;
  sourceItalic?: boolean;
  color: string;
  originalColor: string;
  backgroundColor: string;
  originalBackgroundColor: string;
  backgroundColorChanged?: boolean;
  bold: boolean;
  originalBold: boolean;
  italic: boolean;
  originalItalic: boolean;
  textAlign: 'left' | 'center' | 'right';
  originalTextAlign: 'left' | 'center' | 'right';
  deleted?: boolean;
  ocrConfidence?: number;
  rotation?: number;
  originalRotation?: number;
}

interface LayerImage {
  id: string;
  page: number;
  dataUrl: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
}

interface LayerShape {
  id: string;
  page: number;
  kind: 'rectangle' | 'ellipse' | 'line' | 'highlight' | 'whiteout';
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  borderColor: string;
  borderWidth: number;
  rotation?: number;
}

type PointerEdit =
  | { kind: 'text-resize'; id: string; startX: number; startY: number; width: number; height: number; startFontSize: number; historyRecorded?: boolean }
  | { kind: 'text-move'; id: string; startX: number; startY: number; x: number; y: number; historyRecorded?: boolean }
  | { kind: 'image-resize'; id: string; startX: number; startY: number; width: number; height: number; historyRecorded?: boolean }
  | { kind: 'image-move'; id: string; startX: number; startY: number; x: number; y: number; historyRecorded?: boolean }
  | { kind: 'shape-resize'; id: string; startX: number; startY: number; width: number; height: number; historyRecorded?: boolean }
  | { kind: 'shape-move'; id: string; startX: number; startY: number; x: number; y: number; historyRecorded?: boolean };

interface LayeredSnapshot {
  runs: Map<number, EditableTextRun[]>;
  images: Map<number, LayerImage[]>;
  shapes: Map<number, LayerShape[]>;
  selectedRunId: string;
  selectedImageId: string;
  selectedShapeId: string;
}

interface PdfFontStyleRun {
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  fontFamily: string;
  fontWeight: string;
  fontStyle: string;
}

@Component({
  selector: 'app-layered-editor',
  standalone: true,
  imports: [CommonModule, FormsModule, LayeredToolboxBridge, LanguagePickerComponent],
  templateUrl: './layered-editor.html',
  styleUrl: './layered-editor.css',
})
export class LayeredEditor implements OnDestroy {
  @ViewChild('pageCanvas') pageCanvas?: ElementRef<HTMLCanvasElement>;
  @ViewChild('canvasWorkspace') canvasWorkspace?: ElementRef<HTMLElement>;
  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;
  @ViewChild('imageInput') imageInput?: ElementRef<HTMLInputElement>;
  @ViewChildren('thumbnailCanvas') private thumbnailCanvases?: QueryList<ElementRef<HTMLCanvasElement>>;
  @ViewChild('toolEngine') private toolEngine?: LayeredToolboxBridge;

  pageNumber = 1;
  pageCount = 0;
  toolSelectedPageNumbers = new Set<number>();
  backgroundHiddenPages = new Set<number>();
  zoom = 2.15;
  isLoading = false;
  isSaving = false;
  taskProgress = 0;
  toolTaskLabel = '';
  status = 'Open a PDF to edit text while keeping the original page as the visual background.';
  error = '';
  fileName = '';
  engineVersion = 'Loading PDF.js…';
  editableRuns: EditableTextRun[] = [];
  embeddedPdfFonts: Array<{ family: string; label: string }> = [];
  googleFonts: GoogleFontItem[] = [];
  selectedRunId = '';
  selectedImageId = '';
  selectedShapeId = '';
  textEditing = true;
  toolsVisible = true;
  uiLanguage = 'English';
  menuTranslations: Record<string, string> = {};
  readonly menuLabels: MenuLabel[] = [
    { id: 'ui-home-workspace', label: 'YOUR PDF WORKSPACE' },
    { id: 'ui-home-title', label: 'Everything you need to work with PDFs' },
    { id: 'ui-home-description', label: 'Organize pages, make precise edits, convert files, and protect documents from one place.' },
    { id: 'ui-home-open', label: 'Open a PDF' },
    { id: 'ui-home-note', label: 'Your document is processed in your browser.' },
    { id: 'group-organize', label: 'Organize' },
    { id: 'group-convert', label: 'Convert' },
    { id: 'group-edit', label: 'Edit' },
    { id: 'group-more', label: 'More' },
    { id: 'tool-0', label: 'Insert blank page' },
    { id: 'tool-40', label: 'Add text' },
    { id: 'tool-41', label: 'Add image' },
    { id: 'tool-42', label: 'Add signature' },
    { id: 'tool-43', label: 'Add highlight' },
    { id: 'tool-44', label: 'Add ellipse' },
    { id: 'tool-45', label: 'Add line' },
    { id: 'tool-46', label: 'Add redaction box' },
    { id: 'tool-47', label: 'Add rectangle' },
    { id: 'tool-48', label: 'Add square' },
  ];

  private document?: pdfjsLib.PDFDocumentProxy;
  private sourceBytes?: Uint8Array;
  pageSize = { width: 0, height: 0 };
  private renderTask?: pdfjsLib.RenderTask;
  private loadingTask?: pdfjsLib.PDFDocumentLoadingTask;
  private renderGeneration = 0;
  private readonly editsByPage = new Map<number, EditableTextRun[]>();
  private readonly imagesByPage = new Map<number, LayerImage[]>();
  private readonly shapesByPage = new Map<number, LayerShape[]>();
  private readonly fontStylesByPage = new Map<number, PdfFontStyleRun[]>();
  private readonly loadedPdfFonts = new WeakMap<object, Map<string, Promise<string | undefined>>>();
  private readonly ocrService = new OcrService();
  private pdfRuntimePromise?: Promise<typeof pdfjsLib>;
  private pointerEdit?: PointerEdit;
  private wheelPageChangePending = false;
  private toolEngineOutOfSync = false;
  private readonly undoStack: LayeredSnapshot[] = [];
  private readonly redoStack: LayeredSnapshot[] = [];
  readonly editableFonts = [
    'Arial', 'Calibri', 'Times New Roman', 'Noto Sans Devanagari', 'Noto Serif Devanagari',
    'Mangal', 'Nirmala UI', 'Aparajita', 'Kokila', 'Sanskrit Text',
  ];
  readonly beforeToolAction = (): Promise<{ bytes?: Uint8Array; pageNumber: number; selectedPageNumbers: number[] }> => this.prepareToolAction();

  get pageNumbers(): number[] { return Array.from({ length: this.pageCount }, (_, index) => index + 1); }

  constructor(
    private readonly changeDetector: ChangeDetectorRef,
    private readonly fontService: GoogleFontService,
  ) {
    try {
      this.uiLanguage = localStorage.getItem('pdf-master-studio-language') || 'English';
      this.menuTranslations = JSON.parse(localStorage.getItem('pdf-master-studio-menu-translations') || '{}') as Record<string, string>;
    } catch {
      this.uiLanguage = 'English';
      this.menuTranslations = {};
    }
    this.fontService.loadFontsFromAssets().subscribe({
      next: fonts => { this.googleFonts = fonts; },
      error: error => console.warn('[Layered editor] Could not load bundled font metadata.', error),
    });
  }

  uiText(id: string, fallback: string): string { return this.menuTranslations[`ui-${id}`] || fallback; }
  toolText(index: number, fallback: string): string { return this.menuTranslations[`tool-${index}`] || fallback; }

  applyMenuTranslations(result: MenuTranslationResult): void {
    this.uiLanguage = result.language;
    this.menuTranslations = result.translations;
    try {
      localStorage.setItem('pdf-master-studio-language', result.language);
      localStorage.setItem('pdf-master-studio-menu-translations', JSON.stringify(result.translations));
    } catch {
      // Keep the selected language for this session if storage is unavailable.
    }
    this.toolEngine?.applyMenuTranslations(result);
  }

  get hasDocument(): boolean { return Boolean(this.document); }
  get taskOverlayTitle(): string {
    return this.toolTaskLabel || (this.isSaving ? 'Preparing your export' : 'Opening your PDF');
  }
  get selectedRun(): EditableTextRun | undefined { return this.editableRuns.find(run => run.id === this.selectedRunId); }
  get selectedImage(): LayerImage | undefined { return (this.imagesByPage.get(this.pageNumber) ?? []).find(image => image.id === this.selectedImageId); }
  get selectedShape(): LayerShape | undefined { return (this.shapesByPage.get(this.pageNumber) ?? []).find(shape => shape.id === this.selectedShapeId); }
  get pageImages(): LayerImage[] { return this.imagesByPage.get(this.pageNumber) ?? []; }
  get pageShapes(): LayerShape[] { return this.shapesByPage.get(this.pageNumber) ?? []; }
  get canUndoLayered(): boolean { return this.undoStack.length > 0 || Boolean(this.toolEngine?.canUndo); }
  get canRedoLayered(): boolean { return this.redoStack.length > 0 || Boolean(this.toolEngine?.canRedo); }

  ngOnDestroy(): void {
    this.renderTask?.cancel();
    void this.loadingTask?.destroy();
    void this.ocrService.terminate();
  }

  openFilePicker(): void {
    this.fileInput?.nativeElement.click();
  }

  togglePageBackground(): void {
    const next = new Set(this.backgroundHiddenPages);
    if (next.has(this.pageNumber)) next.delete(this.pageNumber);
    else next.add(this.pageNumber);
    this.backgroundHiddenPages = next;
    this.status = next.has(this.pageNumber)
      ? `Page ${this.pageNumber} background hidden. Download to create a white page with its text and edit layers.`
      : `Page ${this.pageNumber} background restored.`;
  }

  runTool(action: string): void {
    if (action === 'undo' || action === 'redo') { this.runLayeredHistory(action); return; }
    if (action === 'insertBlankPage') { void this.insertBlankPage(); return; }
    if (action === 'addText') { this.addTextRun(); return; }
    if (action === 'chooseImage') { this.openImagePicker(); return; }
    if (action === 'addSignature') { this.addTextRun('Signature'); return; }
    if (action === 'addWhiteout' || action === 'addRedaction') { this.addShape('whiteout'); return; }
    if (action === 'addHighlight') { this.addShape('highlight'); return; }
    if (action === 'addRectangle' || action === 'addSquare') { this.addShape('rectangle', action === 'addSquare'); return; }
    if (action === 'addEllipse') { this.addShape('ellipse'); return; }
    if (action === 'addLine') { this.addShape('line'); return; }
    void this.toolEngine?.run(action);
  }

  async insertBlankPage(afterPage?: number): Promise<void> {
    if (!this.document || !this.sourceBytes?.length || this.isLoading || this.isSaving) return;
    this.error = '';
    this.isSaving = true;
    this.status = 'Inserting a blank page…';
    this.saveCurrentPageEdits();
    const oldRuns = new Map([...this.editsByPage].map(([page, values]) => [page, values.map(value => ({ ...value }))]));
    const oldImages = new Map([...this.imagesByPage].map(([page, values]) => [page, values.map(value => ({ ...value }))]));
    const oldShapes = new Map([...this.shapesByPage].map(([page, values]) => [page, values.map(value => ({ ...value }))]));
    const oldFonts = new Map([...this.fontStylesByPage].map(([page, values]) => [page, values.map(value => ({ ...value }))]));
    try {
      const output = await PDFDocument.load(new Uint8Array(this.sourceBytes));
      const insertAt = Math.max(0, Math.min(output.getPageCount(), afterPage === undefined ? this.pageNumber - 1 : afterPage));
      output.insertPage(insertAt, [this.pageSize.width, this.pageSize.height]);
      const saved = await output.save();
      const bytes = new Uint8Array(saved.length);
      bytes.set(saved);
      const shifted = <T>(source: Map<number, T[]>): Map<number, T[]> => new Map([...source].map(([page, values]) => [page > insertAt ? page + 1 : page, values]));
      const nextSelection = [...this.toolSelectedPageNumbers].map(page => page > insertAt ? page + 1 : page);
      this.renderTask?.cancel();
      await this.loadingTask?.destroy();
      const runtime = await this.getPdfJsRuntime();
      this.sourceBytes = bytes;
      this.loadingTask = runtime.getDocument({ data: bytes.slice() });
      this.document = await this.loadingTask.promise;
      this.pageCount = this.document.numPages;
      this.pageNumber = Math.min(insertAt + 1, this.pageCount);
      this.toolSelectedPageNumbers = new Set(nextSelection.filter(page => page <= this.pageCount));
      if (!this.toolSelectedPageNumbers.size) this.toolSelectedPageNumbers.add(this.pageNumber);
      const restoreShifted = <T>(target: Map<number, T[]>, values: Map<number, T[]>): void => {
        target.clear();
        for (const [page, pageValues] of shifted(values)) target.set(page, pageValues);
      };
      restoreShifted(this.editsByPage, oldRuns);
      restoreShifted(this.imagesByPage, oldImages);
      restoreShifted(this.shapesByPage, oldShapes);
      restoreShifted(this.fontStylesByPage, oldFonts);
      this.editableRuns = this.editsByPage.get(this.pageNumber) ?? [];
      this.undoStack.length = 0;
      this.redoStack.length = 0;
      this.changeDetector.detectChanges();
      await this.renderCurrentPage();
      await this.renderPageThumbnails(this.pageNumbers.filter(page => page >= insertAt + 1));
      this.toolEngineOutOfSync = true;
      if (this.document?.numPages === output.getPageCount()) {
        this.addTextRun('');
        this.status = 'Blank page inserted and ready for typing. The original page and its edits are preserved.';
      }
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not insert a blank page.';
      this.status = '';
    } finally {
      this.isSaving = false;
    }
  }

  addTextRun(initialText = ''): void {
    this.recordLayeredHistory();
    const fontSize = 12;
    const run: EditableTextRun = {
      id: `new-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      page: this.pageNumber, text: initialText, originalText: '',
      x: Math.max(0, (this.pageSize.width - 180) / 2), y: Math.max(0, this.pageSize.height / 2),
      originalX: 0, originalY: 0, width: 180, originalWidth: 0, height: fontSize * 1.25, originalHeight: 0,
      baselineAscent: 0.8, baselineDescent: 0.2, lineHeight: 1.2,
      fontSize, originalFontSize: fontSize, fontFamily: 'Arial', originalFontFamily: 'Arial',
      color: '#111111', originalColor: '#111111', backgroundColor: '#ffffff', originalBackgroundColor: '#ffffff', bold: false, originalBold: false,
      italic: false, originalItalic: false, textAlign: 'left', originalTextAlign: 'left',
    };
    this.editableRuns = [...this.editableRuns, run];
    this.selectedRunId = run.id;
    this.selectedImageId = '';
    this.selectedShapeId = '';
    this.textEditing = true;
    this.saveCurrentPageEdits();
    this.status = 'Text box added. Type text and use the text toolbar to format or resize it.';
    this.changeDetector.detectChanges();
    window.setTimeout(() => {
      const field = window.document.querySelector<HTMLElement>('.text-run.selected');
      field?.focus();
      if (field) {
        const selection = window.getSelection();
        const range = window.document.createRange();
        range.selectNodeContents(field);
        range.collapse(false);
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
    });
  }

  openImagePicker(): void { this.imageInput?.nativeElement.click(); }

  async onImageSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Could not read the selected image.'));
        reader.readAsDataURL(file);
      });
      const image = await this.loadImage(dataUrl);
      const maxWidth = Math.min(240, this.pageSize.width * 0.45);
      const scale = Math.min(1, maxWidth / image.naturalWidth);
      const width = Math.max(24, image.naturalWidth * scale);
      const height = Math.max(24, image.naturalHeight * scale);
      const overlay: LayerImage = {
        id: `image-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        page: this.pageNumber, dataUrl, width, height,
        x: Math.max(0, (this.pageSize.width - width) / 2),
        y: Math.max(0, (this.pageSize.height - height) / 2), rotation: 0,
      };
      this.recordLayeredHistory();
      this.imagesByPage.set(this.pageNumber, [...this.pageImages, overlay]);
      this.selectedImageId = overlay.id;
      this.selectedRunId = '';
      this.selectedShapeId = '';
      this.status = 'Image added. Drag it to move, or drag its corner to resize.';
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not insert the image.';
    } finally {
      input.value = '';
    }
  }

  addShape(kind: LayerShape['kind'], square = false): void {
    this.recordLayeredHistory();
    const width = square ? 80 : kind === 'line' ? 140 : 120;
    const height = kind === 'line' ? 2 : square ? 80 : kind === 'highlight' ? 24 : 70;
    const shape: LayerShape = {
      id: `shape-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      page: this.pageNumber, kind, width, height,
      x: Math.max(0, (this.pageSize.width - width) / 2),
      y: Math.max(0, (this.pageSize.height - height) / 2),
      color: kind === 'whiteout' ? '#ffffff' : kind === 'highlight' ? '#fff17680' : 'transparent',
      borderColor: kind === 'whiteout' ? '#ffffff' : kind === 'highlight' ? '#e6c84f' : '#2563eb',
      borderWidth: kind === 'line' ? 2 : 1,
    };
    this.shapesByPage.set(this.pageNumber, [...this.pageShapes, shape]);
    this.selectedShapeId = shape.id;
    this.selectedRunId = '';
    this.selectedImageId = '';
    this.status = `${kind === 'whiteout' ? 'Whiteout' : kind[0].toUpperCase() + kind.slice(1)} added. Drag to move or resize it.`;
  }

  private loadImage(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Could not load the selected image.'));
      image.src = src;
    });
  }

  runToolSummarizer(): void {
    void this.toolEngine?.openToolSummarizer();
  }

  async onFileSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    if (!files.length) return;
    const displayName = files.length === 1
      ? files[0].name
      : `${files[0].name.replace(/\.pdf$/i, '')}-combined.pdf`;

    this.error = '';
    this.isLoading = true;
    this.status = files.length === 1 ? 'Opening PDF…' : `Combining ${files.length} PDFs…`;
    this.fileName = displayName;
    this.editsByPage.clear();
    this.imagesByPage.clear();
    this.shapesByPage.clear();
    this.fontStylesByPage.clear();
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.editableRuns = [];
    this.selectedRunId = '';
      this.textEditing = true;
      this.zoom = 2.15;
    this.renderTask?.cancel();
    await this.loadingTask?.destroy();

    try {
      const bytes = files.length === 1
        ? new Uint8Array(await files[0].arrayBuffer())
        : await this.combinePdfFiles(files);
      this.sourceBytes = new Uint8Array(bytes);
      const runtime = await this.getPdfJsRuntime();
      // PDF.js may transfer and detach the supplied buffer to its worker.
      // Keep our own copy alive for the editor tool engine below.
      this.loadingTask = runtime.getDocument({ data: bytes.slice() });
      this.document = await this.loadingTask.promise;
      this.pageCount = this.document.numPages;
      this.pageNumber = 1;
      this.toolSelectedPageNumbers = new Set([1]);
      // The canvas is inside a conditional template. Create it before asking
      // PDF.js to render the first page.
      this.isLoading = false;
      this.status = `${displayName} opened. Preparing the shared PDF tools…`;
      this.changeDetector.detectChanges();
      await this.renderCurrentPage();
      await this.toolEngine?.loadFromLayeredEditor(bytes, displayName);
      for (let page = 1; page <= this.pageCount; page++) {
        this.fontStylesByPage.set(page, this.toolEngine?.getLayeredTextMetadata(page) ?? []);
      }
      this.applyPdfFontStyles(this.editableRuns);
      this.saveCurrentPageEdits();
      this.status = `${displayName} opened. Click any text line and type to replace it.`;
      this.toolEngineOutOfSync = false;
      await this.renderPageThumbnails();
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not open this PDF.';
      this.status = '';
    } finally {
      this.isLoading = false;
      input.value = '';
    }
  }

  private async combinePdfFiles(files: File[]): Promise<Uint8Array> {
    const combined = await PDFDocument.create();
    for (const file of files) {
      const source = await PDFDocument.load(new Uint8Array(await file.arrayBuffer()));
      const pages = await combined.copyPages(source, source.getPageIndices());
      pages.forEach(page => combined.addPage(page));
    }
    const saved = await combined.save();
    const bytes = new Uint8Array(saved.length);
    bytes.set(saved);
    return bytes;
  }

  async goToPage(pageNumber: number): Promise<void> {
    if (!this.document || pageNumber < 1 || pageNumber > this.pageCount || pageNumber === this.pageNumber) return;
    const wasSelectingCurrentOnly = this.toolSelectedPageNumbers.size === 1 && this.toolSelectedPageNumbers.has(this.pageNumber);
    this.saveCurrentPageEdits();
    this.pageNumber = pageNumber;
    if (wasSelectingCurrentOnly) this.toolSelectedPageNumbers = new Set([pageNumber]);
    this.selectedRunId = '';
    this.selectedImageId = '';
    this.selectedShapeId = '';
    this.editableRuns = this.editsByPage.get(pageNumber) ?? [];
    this.canvasWorkspace?.nativeElement.scrollTo({ top: 0, left: 0 });
    await this.renderCurrentPage();
  }

  onWorkspaceWheel(event: WheelEvent): void {
    if (!this.document || this.isLoading || this.wheelPageChangePending || Math.abs(event.deltaY) < 36) return;
    const workspace = this.canvasWorkspace?.nativeElement;
    if (workspace) {
      const atTop = workspace.scrollTop <= 1;
      const atBottom = workspace.scrollTop + workspace.clientHeight >= workspace.scrollHeight - 2;
      if ((event.deltaY < 0 && !atTop) || (event.deltaY > 0 && !atBottom)) return;
    }
    const nextPage = this.pageNumber + (event.deltaY > 0 ? 1 : -1);
    if (nextPage < 1 || nextPage > this.pageCount) return;
    this.wheelPageChangePending = true;
    void this.goToPage(nextPage).finally(() => {
      window.setTimeout(() => { this.wheelPageChangePending = false; }, 260);
    });
  }

  private async renderPageThumbnails(pageNumbers?: readonly number[]): Promise<void> {
    if (!this.document) return;
    const document = this.document;
    await new Promise<void>(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())));
    const canvases = this.thumbnailCanvases?.toArray() ?? [];
    const jobs = canvases.map(reference => ({
      canvas: reference.nativeElement,
      pageNumber: Number(reference.nativeElement.dataset['pageNumber']),
    })).filter(job => Number.isInteger(job.pageNumber) && job.pageNumber >= 1 && job.pageNumber <= this.pageCount &&
      (!pageNumbers || pageNumbers.includes(job.pageNumber)));
    let nextJob = 0;
    const renderNext = async (): Promise<void> => {
      while (nextJob < jobs.length) {
        const job = jobs[nextJob++];
        const { canvas, pageNumber } = job;
        try {
          const page = await document.getPage(pageNumber);
          const unitViewport = page.getViewport({ scale: 1, rotation: page.rotate });
          const scale = Math.min(0.22, 92 / unitViewport.width, 132 / unitViewport.height);
          const viewport = page.getViewport({ scale, rotation: page.rotate });
          canvas.width = Math.max(1, Math.ceil(viewport.width));
          canvas.height = Math.max(1, Math.ceil(viewport.height));
          const context = canvas.getContext('2d');
          if (!context) continue;
          await page.render({ canvas, canvasContext: context, viewport }).promise;
        } catch (cause) {
          if (!(cause instanceof Error) || cause.name !== 'RenderingCancelledException') {
            console.warn(`Could not render page ${pageNumber} thumbnail.`, cause);
          }
        }
      }
    };
    // A small worker pool renders large documents progressively without
    // creating dozens of simultaneous PDF.js render tasks.
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, () => renderNext()));
  }

  async changeZoom(amount: number): Promise<void> {
    this.zoom = Math.max(0.5, Math.min(4, Math.round((this.zoom + amount) * 100) / 100));
    await this.renderCurrentPage();
  }

  toggleTools(): void { this.toolsVisible = !this.toolsVisible; }

  setToolPageSelected(pageNumber: number, selected: boolean): void {
    const next = new Set(this.toolSelectedPageNumbers);
    selected ? next.add(pageNumber) : next.delete(pageNumber);
    this.toolSelectedPageNumbers = next;
  }

  selectAllPages(): void {
    this.toolSelectedPageNumbers = new Set(this.pageNumbers);
  }

  clearPageSelection(): void {
    this.toolSelectedPageNumbers = new Set();
  }

  async moveCurrentPage(direction: -1 | 1): Promise<void> {
    await this.movePage(this.pageNumber, direction);
  }

  async movePage(pageNumber: number, direction: -1 | 1): Promise<void> {
    if (!this.document || this.isSaving || this.isLoading) return;
    const target = pageNumber + direction;
    if (target < 1 || target > this.pageCount) return;
    const order = this.pageNumbers;
    [order[pageNumber - 1], order[target - 1]] = [order[target - 1], order[pageNumber - 1]];
    await this.applyPageOrder(order, this.pageNumber, `Moved page ${pageNumber} ${direction < 0 ? 'up' : 'down'}.`);
  }

  async deleteSelectedPages(pageNumbers?: number[]): Promise<void> {
    const selected = [...(pageNumbers ?? [...this.toolSelectedPageNumbers])].filter(page => page >= 1 && page <= this.pageCount).sort((a, b) => a - b);
    if (!this.document || this.isSaving || this.isLoading || !selected.length || selected.length >= this.pageCount) return;
    if (!window.confirm(`Delete ${selected.length} selected page${selected.length === 1 ? '' : 's'}?`)) return;
    const removed = new Set(selected);
    const order = this.pageNumbers.filter(page => !removed.has(page));
    const nextCurrent = removed.has(this.pageNumber)
      ? order[Math.min(this.pageNumber - 1, order.length - 1)]
      : this.pageNumber;
    await this.applyPageOrder(order, nextCurrent, `Deleted ${selected.length} page${selected.length === 1 ? '' : 's'}.`);
  }

  private async applyPageOrder(order: number[], currentOldPage: number, resultMessage: string): Promise<void> {
    if (!this.document || !this.sourceBytes?.length || this.isSaving || !order.length) return;
    this.saveCurrentPageEdits();
    const cloneMap = <T>(map: Map<number, T[]>): Map<number, T[]> =>
      new Map([...map].map(([page, values]) => [page, values.map(value => ({ ...value }))]));
    const oldRuns = cloneMap(this.editsByPage);
    const oldImages = cloneMap(this.imagesByPage);
    const oldShapes = cloneMap(this.shapesByPage);
    const oldFonts = cloneMap(this.fontStylesByPage);
    const oldBackgrounds = new Set(this.backgroundHiddenPages);
    const oldSelection = [...this.toolSelectedPageNumbers];
    this.isSaving = true;
    this.error = '';
    this.status = 'Updating page order…';
    try {
      const source = await PDFDocument.load(new Uint8Array(this.sourceBytes));
      const workingOrder = this.pageNumbers;
      for (let targetIndex = 0; targetIndex < order.length; targetIndex++) {
        const currentIndex = workingOrder.indexOf(order[targetIndex]);
        if (currentIndex === targetIndex) continue;
        const page = source.getPage(currentIndex);
        source.removePage(currentIndex);
        source.insertPage(targetIndex, page);
        const [movedPage] = workingOrder.splice(currentIndex, 1);
        workingOrder.splice(targetIndex, 0, movedPage);
      }
      while (source.getPageCount() > order.length) source.removePage(source.getPageCount() - 1);
      const bytes = await source.save({ useObjectStreams: true });
      const oldToNew = new Map(order.map((oldPage, index) => [oldPage, index + 1]));
      const newCurrent = oldToNew.get(currentOldPage) ?? 1;
      const newSelection = oldSelection.flatMap(page => oldToNew.has(page) ? [oldToNew.get(page)!] : []);
      const changedThumbnails = order.flatMap((oldPage, index) => oldPage === index + 1 ? [] : [index + 1]);
      await this.receiveToolDocument({
        bytes: new Uint8Array(bytes), fileName: this.fileName,
        pageNumber: newCurrent, selectedPageNumbers: newSelection,
      }, { renderCurrentPage: false, thumbnailPages: changedThumbnails });
      const restore = <T>(target: Map<number, T[]>, original: Map<number, T[]>): void => {
        target.clear();
        for (const [oldPage, values] of original) {
          const newPage = oldToNew.get(oldPage);
          if (newPage !== undefined) target.set(newPage, values.map(value => ({ ...value })));
        }
      };
      restore(this.editsByPage, oldRuns);
      restore(this.imagesByPage, oldImages);
      restore(this.shapesByPage, oldShapes);
      restore(this.fontStylesByPage, oldFonts);
      this.backgroundHiddenPages = new Set([...oldBackgrounds].flatMap(page => oldToNew.has(page) ? [oldToNew.get(page)!] : []));
      this.editableRuns = this.editsByPage.get(this.pageNumber) ?? [];
      await this.renderCurrentPage();
      this.status = resultMessage;
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not update the page order.';
      this.status = '';
    } finally {
      this.isSaving = false;
    }
  }

  selectRun(run: EditableTextRun, event: Event): void {
    event.stopPropagation();
    this.selectedRunId = run.id;
    this.selectedImageId = '';
    this.selectedShapeId = '';
    // Selecting a text run is the edit action. This avoids leaving the field
    // read-only after the user has clicked it and makes keyboard input work.
    this.textEditing = true;
  }

  textToolbarLeft(run: EditableTextRun): number {
    const toolbarWidth = Math.max(320, Math.min(880, window.innerWidth - 32));
    const pageWidth = this.pageSize.width * this.zoom;
    return Math.max(8, Math.min(run.x * this.zoom, pageWidth - toolbarWidth - 8));
  }

  textToolbarTop(run: EditableTextRun): number {
    const toolbarHeight = window.innerWidth <= 760 ? 190 : 104;
    const aboveText = run.y * this.zoom - toolbarHeight - 18;
    if (aboveText >= 8) return aboveText;
    return run.y * this.zoom + run.height * this.zoom + 18;
  }

  selectImage(image: LayerImage, event: Event): void {
    event.stopPropagation();
    this.selectedImageId = image.id; this.selectedRunId = ''; this.selectedShapeId = '';
  }

  selectShape(shape: LayerShape, event: Event): void {
    event.stopPropagation();
    this.selectedShapeId = shape.id; this.selectedRunId = ''; this.selectedImageId = '';
  }

  resizeRunForText(run: EditableTextRun): void {
    const canvas = window.document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return;
    context.font = `${run.italic ? 'italic ' : ''}${run.bold ? '700 ' : '400 '}${run.fontSize}px ${run.fontFamily}`;
    const measured = Math.ceil(context.measureText(run.text).width + 2);
    const maxPageWidth = Math.max(run.originalWidth, this.pageSize.width - run.x);
    run.width = Math.min(Math.max(run.originalWidth, measured), maxPageWidth);
    run.height = Math.max(run.height, run.fontSize * 1.25);
  }

  textEditorHeight(run: EditableTextRun): number {
    return Math.max(run.height, run.fontSize * 1.25);
  }

  updateRunText(run: EditableTextRun, value: string): void {
    if (run.text !== value) this.recordLayeredHistory();
    run.text = value;
    run.deleted = false;
    this.resizeRunForText(run);
  }

  updateRunTextFromElement(run: EditableTextRun, event: Event): void {
    const element = event.currentTarget as HTMLElement;
    this.updateRunText(run, element.innerText.replace(/[\r\n]+/g, ''));
  }

  setRunFontSize(run: EditableTextRun, size: number): void {
    if (!Number.isFinite(size)) return;
    const nextSize = Math.max(5, Math.min(96, size));
    if (run.fontSize === nextSize) return;
    this.recordLayeredHistory();
    run.fontSize = nextSize;
    run.height = Math.max(run.originalHeight, run.height, run.fontSize * 1.25);
    this.resizeRunForText(run);
    this.saveCurrentPageEdits();
    this.changeDetector.detectChanges();
  }

  increaseRunFontSize(run: EditableTextRun): void { this.setRunFontSize(run, run.fontSize + 2); }
  decreaseRunFontSize(run: EditableTextRun): void { this.setRunFontSize(run, run.fontSize - 2); }

  fontSizeInPoints(run: EditableTextRun): number {
    return Math.ceil(run.fontSize * 72 / 96);
  }

  setRunFontSizeInPoints(run: EditableTextRun, points: number): void {
    if (Number.isFinite(points)) this.setRunFontSize(run, points * 96 / 72);
  }

  async setRunFontFamily(run: EditableTextRun, family: string): Promise<void> {
    if (run.fontFamily === family) return;
    await this.fontService.loadFontToDOM(family);
    this.recordLayeredHistory(); run.fontFamily = family; this.resizeRunForText(run);
  }

  hasFontOption(family: string): boolean {
    return this.editableFonts.includes(family)
      || this.googleFonts.some(font => font.family === family)
      || this.embeddedPdfFonts.some(font => font.family === family);
  }
  setRunColor(run: EditableTextRun, color: string): void {
    if (run.color === color) return;
    this.recordLayeredHistory(); run.color = color;
  }
  setRunBackgroundColor(run: EditableTextRun, color: string): void {
    if (run.backgroundColor === color) return;
    this.recordLayeredHistory();
    run.backgroundColor = color;
    run.backgroundColorChanged = color.toLowerCase() !== run.originalBackgroundColor.toLowerCase();
  }
  setRunAlignment(run: EditableTextRun, alignment: 'left' | 'center' | 'right'): void {
    if (run.textAlign === alignment) return;
    this.recordLayeredHistory(); run.textAlign = alignment;
  }
  toggleRunBold(run: EditableTextRun): void { this.recordLayeredHistory(); run.bold = !run.bold; }
  toggleRunItalic(run: EditableTextRun): void { this.recordLayeredHistory(); run.italic = !run.italic; }
  setImageSize(image: LayerImage, axis: 'width' | 'height', value: number): void {
    if (!Number.isFinite(value) || value <= 0 || image[axis] === value) return;
    this.recordLayeredHistory(); image[axis] = Math.max(24, value);
  }
  setShapeBorder(shape: LayerShape, color: string): void { if (shape.borderColor !== color) { this.recordLayeredHistory(); shape.borderColor = color; } }
  setShapeFill(shape: LayerShape, color: string): void { if (shape.color !== color) { this.recordLayeredHistory(); shape.color = color; } }

  removeRun(run: EditableTextRun): void {
    this.recordLayeredHistory();
    if (run.originalText) {
      run.text = '';
      run.deleted = true;
    } else {
      this.editableRuns = this.editableRuns.filter(item => item.id !== run.id);
    }
    this.selectedRunId = '';
    this.saveCurrentPageEdits();
  }

  beginTextMove(run: EditableTextRun, event: PointerEvent): void { this.beginPointerEdit('text-move', run.id, run.x, run.y, event); }
  beginTextResize(run: EditableTextRun, event: PointerEvent): void {
    this.beginPointerEdit('text-resize', run.id, run.width, run.height, event);
    if (this.pointerEdit?.kind === 'text-resize') this.pointerEdit.startFontSize = run.fontSize;
  }
  beginImageMove(image: LayerImage, event: PointerEvent): void { this.beginPointerEdit('image-move', image.id, image.x, image.y, event); }
  beginImageResize(image: LayerImage, event: PointerEvent): void { this.beginPointerEdit('image-resize', image.id, image.width, image.height, event); }
  beginShapeMove(shape: LayerShape, event: PointerEvent): void { this.beginPointerEdit('shape-move', shape.id, shape.x, shape.y, event); }
  beginShapeResize(shape: LayerShape, event: PointerEvent): void { this.beginPointerEdit('shape-resize', shape.id, shape.width, shape.height, event); }

  private beginPointerEdit(kind: PointerEdit['kind'], id: string, first: number, second: number, event: PointerEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (kind.startsWith('text-')) { this.selectedRunId = id; this.selectedImageId = ''; this.selectedShapeId = ''; }
    else if (kind.startsWith('image-')) { this.selectedImageId = id; this.selectedRunId = ''; this.selectedShapeId = ''; }
    else { this.selectedShapeId = id; this.selectedRunId = ''; this.selectedImageId = ''; }
    const resize = kind.endsWith('resize');
    this.pointerEdit = {
      kind, id, startX: event.clientX, startY: event.clientY,
      historyRecorded: false,
      ...(resize ? { width: first, height: second } : { x: first, y: second }),
    } as PointerEdit;
  }

  @HostListener('document:pointermove', ['$event'])
  onDocumentPointerMove(event: PointerEvent): void {
    const edit = this.pointerEdit;
    if (!edit) return;
    const dx = (event.clientX - edit.startX) / this.zoom;
    const dy = (event.clientY - edit.startY) / this.zoom;
    if (!edit.historyRecorded && (Math.abs(dx) > 0.25 || Math.abs(dy) > 0.25)) {
      this.recordLayeredHistory();
      edit.historyRecorded = true;
    }
    if (edit.kind.startsWith('text-')) {
      const run = this.editableRuns.find(item => item.id === edit.id);
      if (!run) return;
      if (edit.kind === 'text-resize') {
        run.fontSize = Math.max(5, Math.min(96, edit.startFontSize + (dx + dy) * 0.08));
        run.width = Math.max(run.originalWidth, edit.width + dx, 30);
        run.height = Math.max(run.originalHeight, edit.height + dy, run.fontSize * 1.25);
        this.resizeRunForText(run);
      } else {
        const move = edit as Extract<PointerEdit, { kind: 'text-move' }>;
        run.x = Math.max(0, Math.min(this.pageSize.width - run.width, move.x + dx));
        run.y = Math.max(0, Math.min(this.pageSize.height - run.height, move.y + dy));
      }
      return;
    }
    if (edit.kind.startsWith('image-')) {
      const image = this.pageImages.find(item => item.id === edit.id);
      if (!image) return;
      if (edit.kind === 'image-resize') {
        const ratio = edit.width / Math.max(1, edit.height);
        image.width = Math.max(24, edit.width + dx);
        image.height = Math.max(24, image.width / ratio);
      } else {
        const move = edit as Extract<PointerEdit, { kind: 'image-move' }>;
        image.x = Math.max(0, Math.min(this.pageSize.width - image.width, move.x + dx));
        image.y = Math.max(0, Math.min(this.pageSize.height - image.height, move.y + dy));
      }
      return;
    }
    const shape = this.pageShapes.find(item => item.id === edit.id);
    if (!shape) return;
    if (edit.kind === 'shape-resize') {
      shape.width = Math.max(8, edit.width + dx);
      shape.height = shape.kind === 'line' ? shape.height : Math.max(8, edit.height + dy);
    } else {
      const move = edit as Extract<PointerEdit, { kind: 'shape-move' }>;
      shape.x = Math.max(0, Math.min(this.pageSize.width - shape.width, move.x + dx));
      shape.y = Math.max(0, Math.min(this.pageSize.height - shape.height, move.y + dy));
    }
  }

  @HostListener('document:pointerup')
  onDocumentPointerUp(): void { this.pointerEdit = undefined; }

  rotateSelectedImage(): void { if (this.selectedImage) { this.recordLayeredHistory(); this.selectedImage.rotation = (this.selectedImage.rotation + 90) % 360; } }
  removeSelectedImage(): void {
    if (!this.selectedImage) return;
    this.recordLayeredHistory();
    this.imagesByPage.set(this.pageNumber, this.pageImages.filter(image => image.id !== this.selectedImageId));
    this.selectedImageId = '';
  }
  removeSelectedShape(): void {
    if (!this.selectedShape) return;
    this.recordLayeredHistory();
    this.shapesByPage.set(this.pageNumber, this.pageShapes.filter(shape => shape.id !== this.selectedShapeId));
    this.selectedShapeId = '';
  }

  toggleTextEditing(): void {
    this.textEditing = !this.textEditing;
    this.status = this.textEditing
      ? 'Edit guides are shown. Click any text line and type to replace it.'
      : 'Edit guides are hidden. Text fields remain directly editable.';
  }

  closeSelection(): void {
    this.selectedRunId = '';
    this.selectedImageId = '';
    this.selectedShapeId = '';
  }

  hasChanged(run: EditableTextRun): boolean {
    return Boolean(run.deleted) || run.text !== run.originalText || run.x !== run.originalX || run.y !== run.originalY
      || run.fontSize !== run.originalFontSize || run.fontFamily !== run.originalFontFamily
      || run.color !== run.originalColor || run.bold !== run.originalBold || run.italic !== run.originalItalic
      || run.backgroundColor !== run.originalBackgroundColor
      || run.textAlign !== run.originalTextAlign || run.width !== run.originalWidth || run.height !== run.originalHeight;
  }

  sourceMaskWidth(run: EditableTextRun): number {
    // Mask only the original text area. Expanding across the replacement width
    // can paint over nearby table rules and other page artwork.
    return run.originalText ? run.originalWidth : run.width;
  }

  sourceMaskHeight(run: EditableTextRun): number {
    return run.originalText ? run.originalHeight : run.height;
  }

  sourceMaskLeft(run: EditableTextRun): number {
    return run.originalText ? run.originalX : run.x;
  }

  sourceMaskTop(run: EditableTextRun): number {
    return run.originalText ? run.originalY : run.y;
  }

  async downloadEditedPdf(): Promise<void> {
    if (!this.document || this.isSaving) return;
    this.isSaving = true;
    this.taskProgress = 0;
    this.error = '';
    this.status = 'Preparing the edited PDF while preserving the original page content…';
    try {
      const ownedBytes = await this.buildEditedPdfBytes();
      this.taskProgress = Math.max(this.taskProgress, 94);
      const blob = new Blob([ownedBytes.buffer as ArrayBuffer], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const anchor = window.document.createElement('a');
      anchor.href = url;
      anchor.download = `${this.fileName.replace(/\.pdf$/i, '') || 'edited-document'}-visual-edit.pdf`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      this.taskProgress = 100;
      this.status = 'Edited PDF downloaded. Unchanged page text and vector content remain intact.';
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not save the edited PDF.';
      this.status = '';
    } finally {
      this.isSaving = false;
    }
  }

  async exportLayeredImages(options: {
    action: 'downloadPng' | 'downloadJpeg' | 'downloadSelectedImagesZip' | 'downloadAllImagesZip';
    type: 'image/png' | 'image/jpeg'; scale: number; quality: number; pageNumber: number; selectedPages: number[];
  }): Promise<void> {
    if (!this.document || this.isSaving) return;
    this.saveCurrentPageEdits();
    this.isSaving = true;
    this.taskProgress = 2;
    this.error = '';
    const archive = options.action === 'downloadSelectedImagesZip' || options.action === 'downloadAllImagesZip';
    const targets = options.action === 'downloadAllImagesZip'
      ? this.pageNumbers
      : options.action === 'downloadSelectedImagesZip'
        ? [...this.toolSelectedPageNumbers].filter(page => page >= 1 && page <= this.pageCount).sort((a, b) => a - b)
        : [Math.min(this.pageCount, Math.max(1, this.pageNumber))];
    const type = archive ? 'image/png' : options.type;
    const extension = type === 'image/png' ? 'png' : 'jpg';
    const files: { name: string; data: Uint8Array }[] = [];
    try {
      if (!targets.length) throw new Error('Select at least one page first.');
      for (const [index, pageNumber] of targets.entries()) {
        this.status = archive ? `Converting page ${pageNumber} of ${this.pageCount}…` : 'Rendering the current page image…';
        const canvas = await this.renderSourcePageImage(pageNumber, options.scale, archive);
        const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(result => result
          ? resolve(result) : reject(new Error(`Could not encode page ${pageNumber}.`)), type,
        type === 'image/jpeg' ? Math.max(0.35, Math.min(1, options.quality)) : undefined));
        if (archive) files.push({ name: `page-${String(pageNumber).padStart(3, '0')}.${extension}`, data: new Uint8Array(await blob.arrayBuffer()) });
        else this.downloadBlob(blob, `${this.fileName.replace(/\.pdf$/i, '') || 'document'}-page-${pageNumber}.${extension}`, type);
        canvas.width = 1;
        canvas.height = 1;
        this.taskProgress = Math.round(((index + 1) / targets.length) * 90);
      }
      if (archive) {
        const name = options.action === 'downloadAllImagesZip' ? 'all-page-images.zip' : 'selected-page-images.zip';
        const bytes = this.createZip(files);
        this.downloadBlob(new Blob([bytes.buffer as ArrayBuffer], { type: 'application/zip' }), name, 'application/zip');
      }
      this.taskProgress = 100;
      this.status = archive ? `Exported ${files.length} page image(s).` : `Page ${targets[0]} exported as ${extension.toUpperCase()}.`;
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not export the page image.';
      this.status = '';
    } finally {
      this.isSaving = false;
    }
  }

  async exportBookletOrder(): Promise<void> {
    if (!this.document || !this.sourceBytes?.length || this.isSaving) return;
    this.saveCurrentPageEdits();
    this.isSaving = true;
    this.taskProgress = 1;
    this.error = '';
    try {
      const source = await PDFDocument.load(new Uint8Array(this.sourceBytes));
      const output = await PDFDocument.create();
      const order: number[] = [];
      let left = 0, right = this.pageCount - 1;
      while (left <= right) {
        order.push(right);
        if (left !== right) order.push(left);
        left += 1;
        right -= 1;
      }
      for (const [index, pageIndex] of order.entries()) {
        const pageNumber = pageIndex + 1;
        this.status = `Preparing booklet page ${index + 1} of ${order.length}…`;
        const runs = this.editsByPage.get(pageNumber) ?? (pageNumber === this.pageNumber ? this.editableRuns : []);
        const edited = runs.some(run => this.hasChanged(run)) || Boolean(this.imagesByPage.get(pageNumber)?.length)
          || Boolean(this.shapesByPage.get(pageNumber)?.length);
        if (!edited) {
          const [copied] = await output.copyPages(source, [pageIndex]);
          output.addPage(copied);
        } else {
          const canvas = await this.renderSourcePageImage(pageNumber, 2.5, true);
          const image = await output.embedPng(await new Promise<Uint8Array>((resolve, reject) => canvas.toBlob(async blob => {
            if (!blob) { reject(new Error(`Could not render booklet page ${pageNumber}.`)); return; }
            resolve(new Uint8Array(await blob.arrayBuffer()));
          }, 'image/png')));
          output.addPage([canvas.width / 2.5, canvas.height / 2.5]).drawImage(image, { x: 0, y: 0, width: canvas.width / 2.5, height: canvas.height / 2.5 });
          canvas.width = 1; canvas.height = 1;
        }
        this.taskProgress = Math.round(((index + 1) / order.length) * 90);
      }
      const bytes = await output.save({ useObjectStreams: true });
      this.downloadBlob(new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }), 'booklet-order.pdf', 'application/pdf');
      this.taskProgress = 100;
      this.status = 'Booklet order PDF downloaded.';
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not create booklet order.';
      this.status = '';
    } finally {
      this.isSaving = false;
    }
  }

  async exportLayeredToolAction(action: 'optimize' | 'letterFit' | 'exportHtml' | 'visualRebuild'): Promise<void> {
    if (!this.document || !this.sourceBytes?.length || this.isSaving) return;
    this.saveCurrentPageEdits();
    this.isSaving = true;
    this.taskProgress = 1;
    this.error = '';
    try {
      if (action === 'visualRebuild') {
        const source = await PDFDocument.load(new Uint8Array(this.sourceBytes));
        const output = await PDFDocument.create();
        for (let pageNumber = 1; pageNumber <= this.pageCount; pageNumber += 1) {
          this.status = `Rebuilding page ${pageNumber} of ${this.pageCount}…`;
          const runs = this.editsByPage.get(pageNumber) ?? (pageNumber === this.pageNumber ? this.editableRuns : []);
          const edited = runs.some(run => this.hasChanged(run)) || Boolean(this.imagesByPage.get(pageNumber)?.length)
            || Boolean(this.shapesByPage.get(pageNumber)?.length);
          if (!edited) {
            const [original] = await output.copyPages(source, [pageNumber - 1]);
            output.addPage(original);
          } else {
            const pdfPage = await this.document.getPage(pageNumber);
            const unitViewport = pdfPage.getViewport({ scale: 1, rotation: pdfPage.rotate });
            const canvas = await this.renderSourcePageImage(pageNumber, 2, true);
            const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error(`Could not render page ${pageNumber}.`)), 'image/jpeg', 0.92));
            const image = await output.embedJpg(new Uint8Array(await blob.arrayBuffer()));
            const scaleX = canvas.width / unitViewport.width, scaleY = canvas.height / unitViewport.height;
            const target = output.addPage([canvas.width / scaleX, canvas.height / scaleY]);
            target.drawImage(image, { x: 0, y: 0, width: canvas.width / scaleX, height: canvas.height / scaleY });
            canvas.width = 1; canvas.height = 1;
          }
          this.taskProgress = Math.round(pageNumber / this.pageCount * 88);
        }
        const bytes = await output.save({ useObjectStreams: true });
        this.downloadBlob(new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }), 'visual-rebuild.pdf', 'application/pdf');
        this.status = 'Visual Rebuild downloaded. Untouched pages retain their original PDF content; only edited pages are rendered.';
      } else if (action === 'exportHtml') {
        const pages: string[] = [];
        for (let pageNumber = 1; pageNumber <= this.pageCount; pageNumber += 1) {
          this.status = `Preparing HTML page ${pageNumber} of ${this.pageCount}…`;
          const sourcePage = await this.document.getPage(pageNumber);
          const content = await sourcePage.getTextContent();
          const text = content.items.map(item => 'str' in item ? String(item.str ?? '') : '').filter(Boolean).join(' ');
          const canvas = await this.renderSourcePageImage(pageNumber, 1.5, true);
          const preview = canvas.toDataURL('image/jpeg', 0.84);
          canvas.width = 1; canvas.height = 1;
          pages.push(`<section><img src="${preview}" alt="PDF page ${pageNumber}"><details><summary>Editable extracted text for page ${pageNumber}</summary><article contenteditable="true">${this.escapeHtml(text)}</article></details></section>`);
          this.taskProgress = Math.round(pageNumber / this.pageCount * 85);
        }
        const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${this.escapeHtml(this.fileName || 'PDF export')}</title><style>body{margin:0;padding:24px;background:#eef2f7;font:14px Arial,sans-serif}section{max-width:900px;margin:0 auto 28px;background:white;box-shadow:0 2px 14px #0002}img{display:block;width:100%;height:auto}details{padding:14px 18px}summary{cursor:pointer;font-weight:700}article{padding-top:12px;line-height:1.6;white-space:pre-wrap;outline-color:#3471d5}</style></head><body>${pages.join('\n')}</body></html>`;
        this.downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), 'converted.html', 'text/html');
        this.status = 'HTML export downloaded with original page artwork and editable extracted text.';
      } else {
        const editedBytes = await this.buildEditedPdfBytes();
        if (action === 'optimize') {
          this.downloadBlob(new Blob([editedBytes.buffer as ArrayBuffer], { type: 'application/pdf' }), 'optimized.pdf', 'application/pdf');
          this.status = 'Fast Web Save PDF downloaded. The original page artwork is preserved and your layered edits remain in the editor.';
        } else {
          const source = await PDFDocument.load(editedBytes);
          const output = await PDFDocument.create();
          const pages = await output.embedPdf(editedBytes, source.getPageIndices());
          for (const page of pages) {
            const width = 612, height = 792;
            const scale = Math.min(width / page.width, height / page.height) * 0.94;
            const target = output.addPage([width, height]);
            target.drawPage(page, { x: (width - page.width * scale) / 2, y: (height - page.height * scale) / 2, xScale: scale, yScale: scale });
          }
          const bytes = await output.save({ useObjectStreams: true });
          this.downloadBlob(new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' }), 'letter-fit.pdf', 'application/pdf');
          this.status = `US Letter fit PDF downloaded with ${pages.length} page(s).`;
        }
      }
      this.taskProgress = 100;
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not export this document.';
      this.status = '';
    } finally {
      this.isSaving = false;
    }
  }

  async duplicateLayeredSelectedPages(): Promise<void> {
    if (!this.document || !this.sourceBytes?.length || this.isSaving) return;
    const selected = [...this.toolSelectedPageNumbers].filter(page => page >= 1 && page <= this.pageCount).sort((a, b) => a - b);
    if (!selected.length) { this.error = 'Select at least one page to duplicate.'; return; }
    this.saveCurrentPageEdits();
    this.isSaving = true;
    this.taskProgress = 5;
    this.error = '';
    const cloneMap = <T extends { id: string; page?: number }>(map: Map<number, T[]>): Map<number, T[]> => new Map([...map].map(([page, values]) => [page, values.map(value => ({ ...value }))]));
    const oldRuns = cloneMap(this.editsByPage), oldImages = cloneMap(this.imagesByPage), oldShapes = cloneMap(this.shapesByPage);
    try {
      const source = await PDFDocument.load(new Uint8Array(this.sourceBytes));
      const output = await PDFDocument.create();
      const originalPages = await output.copyPages(source, source.getPageIndices());
      originalPages.forEach(page => output.addPage(page));
      const duplicates: { from: number; to: number }[] = [];
      for (const pageNumber of selected) {
        const [copy] = await output.copyPages(source, [pageNumber - 1]);
        output.addPage(copy);
        duplicates.push({ from: pageNumber, to: output.getPageCount() });
      }
      const bytes = await output.save({ useObjectStreams: true });
      const nextPage = this.pageNumber;
      await this.receiveToolDocument({ bytes: new Uint8Array(bytes), fileName: this.fileName, pageNumber: nextPage, selectedPageNumbers: selected },
        { renderCurrentPage: false, thumbnailPages: duplicates.map(page => page.to) });
      const appendClones = <T extends { id: string; page?: number }>(target: Map<number, T[]>, original: Map<number, T[]>): void => {
        for (const { from, to } of duplicates) {
          const values = original.get(from) ?? [];
          if (values.length) target.set(to, values.map(value => ({ ...value, id: `${value.id}-copy-${to}-${Math.random().toString(36).slice(2, 7)}`, ...(value.page === undefined ? {} : { page: to }) })));
        }
      };
      appendClones(this.editsByPage, oldRuns); appendClones(this.imagesByPage, oldImages); appendClones(this.shapesByPage, oldShapes);
      this.editableRuns = this.editsByPage.get(this.pageNumber) ?? [];
      this.status = `${duplicates.length} selected page(s) duplicated with their layered edits preserved.`;
      await this.renderCurrentPage();
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not duplicate the selected pages.';
      this.status = '';
    } finally {
      this.isSaving = false;
    }
  }

  async duplicatePage(pageNumber: number): Promise<void> {
    if (pageNumber < 1 || pageNumber > this.pageCount || this.isSaving || this.isLoading) return;
    const previousSelection = this.toolSelectedPageNumbers;
    this.toolSelectedPageNumbers = new Set([pageNumber]);
    await this.duplicateLayeredSelectedPages();
    this.toolSelectedPageNumbers = new Set([...previousSelection].filter(page => page <= this.pageCount));
    this.changeDetector.detectChanges();
  }

  async rotateLayeredPages(amount: number, pageNumbers?: number[]): Promise<void> {
    if (!this.document || !this.sourceBytes?.length || this.isSaving) return;
    this.saveCurrentPageEdits();
    const targets = [...(pageNumbers ?? this.toolSelectedPageNumbers)].filter(page => page >= 1 && page <= this.pageCount);
    if (!targets.length) targets.push(this.pageNumber);
    const saveMap = <T extends object>(map: Map<number, T[]>): Map<number, T[]> => new Map([...map].map(([page, values]) => [page, values.map(value => ({ ...value }))]));
    const savedRuns = saveMap(this.editsByPage), savedImages = saveMap(this.imagesByPage), savedShapes = saveMap(this.shapesByPage), savedFonts = saveMap(this.fontStylesByPage);
    this.isSaving = true;
    this.taskProgress = 2;
    this.error = '';
    try {
      const pdf = await PDFDocument.load(new Uint8Array(this.sourceBytes));
      for (const pageNumber of targets) {
        const sourcePage = await this.document.getPage(pageNumber);
        const viewport = sourcePage.getViewport({ scale: 1, rotation: sourcePage.rotate });
        const turns = ((amount % 360) + 360) % 360;
        const rotateBox = (x: number, y: number, width: number, height: number): { x: number; y: number; width: number; height: number } => {
          if (turns === 90) return { x: viewport.height - y - height, y: x, width: height, height: width };
          if (turns === 180) return { x: viewport.width - x - width, y: viewport.height - y - height, width, height };
          if (turns === 270) return { x: y, y: viewport.width - x - width, width: height, height: width };
          return { x, y, width, height };
        };
        for (const run of savedRuns.get(pageNumber) ?? []) {
          const currentPoint = rotateBox(run.x + run.width / 2, run.y + run.height / 2, 0, 0);
          const originalPoint = rotateBox(run.originalX + run.originalWidth / 2, run.originalY + run.originalHeight / 2, 0, 0);
          run.x = currentPoint.x - run.width / 2; run.y = currentPoint.y - run.height / 2;
          run.originalX = originalPoint.x - run.originalWidth / 2; run.originalY = originalPoint.y - run.originalHeight / 2;
          run.rotation = ((run.rotation ?? 0) + amount + 360) % 360;
          run.originalRotation = ((run.originalRotation ?? 0) + amount + 360) % 360;
        }
        const rotateCenter = (x: number, y: number): { x: number; y: number } => turns === 90
          ? { x: viewport.height - y, y: x }
          : turns === 180 ? { x: viewport.width - x, y: viewport.height - y }
            : turns === 270 ? { x: y, y: viewport.width - x } : { x, y };
        for (const image of savedImages.get(pageNumber) ?? []) {
          const center = rotateCenter(image.x + image.width / 2, image.y + image.height / 2);
          image.x = center.x - image.width / 2; image.y = center.y - image.height / 2;
          image.rotation = (image.rotation + amount + 360) % 360;
        }
        for (const shape of savedShapes.get(pageNumber) ?? []) {
          const center = rotateCenter(shape.x + shape.width / 2, shape.y + shape.height / 2);
          shape.x = center.x - shape.width / 2; shape.y = center.y - shape.height / 2;
          shape.rotation = ((shape.rotation ?? 0) + amount + 360) % 360;
        }
        const page = pdf.getPage(pageNumber - 1);
        const rotation = ((page.getRotation().angle + amount) % 360 + 360) % 360;
        page.setRotation(degrees(rotation));
      }
      const bytes = await pdf.save({ useObjectStreams: true });
      const currentPage = this.pageNumber;
      const selected = [...this.toolSelectedPageNumbers];
      await this.receiveToolDocument({ bytes: new Uint8Array(bytes), fileName: this.fileName, pageNumber: currentPage, selectedPageNumbers: selected },
        { renderCurrentPage: false, thumbnailPages: targets });
      const restoreMap = <T>(target: Map<number, T[]>, saved: Map<number, T[]>): void => {
        target.clear();
        for (const [page, values] of saved) target.set(page, values);
      };
      restoreMap(this.editsByPage, savedRuns); restoreMap(this.imagesByPage, savedImages);
      restoreMap(this.shapesByPage, savedShapes); restoreMap(this.fontStylesByPage, savedFonts);
      this.editableRuns = this.editsByPage.get(this.pageNumber) ?? [];
      await this.renderCurrentPage();
      this.status = `Rotated ${targets.length} page(s). Text, image, and shape layers remain available for editing.`;
      this.taskProgress = 100;
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not rotate the selected page(s).';
      this.status = '';
    } finally {
      this.isSaving = false;
    }
  }

  private async renderSourcePageImage(pageNumber: number, requestedScale: number, batch: boolean): Promise<HTMLCanvasElement> {
    const source = this.document;
    if (!source) throw new Error('Open a PDF before exporting images.');
    const page = await source.getPage(pageNumber);
    const unitViewport = page.getViewport({ scale: 1, rotation: page.rotate });
    const requested = Math.max(1, Math.min(7, Number(requestedScale) || 4));
    const maxPixels = batch ? 5_000_000 : 36_000_000;
    const scale = Math.min(requested, 10_000 / unitViewport.width, 10_000 / unitViewport.height,
      Math.sqrt(maxPixels / Math.max(1, unitViewport.width * unitViewport.height)));
    const viewport = page.getViewport({ scale, rotation: page.rotate });
    const canvas = window.document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not create an image canvas.');
    await page.render({ canvas, canvasContext: context, viewport }).promise;

    const runs = this.editsByPage.get(pageNumber) ?? (pageNumber === this.pageNumber ? this.editableRuns : []);
    const images = this.imagesByPage.get(pageNumber) ?? [];
    const shapes = this.shapesByPage.get(pageNumber) ?? [];
    if (!runs.some(run => this.hasChanged(run)) && !images.length && !shapes.length) return canvas;

    // Untouched pages come straight from the source PDF; only a page with live
    // layered changes receives the canvas paint pass.
    context.setTransform(scale, 0, 0, scale, 0, 0);
    for (const image of images) {
      const element = await this.loadImage(image.dataUrl);
      context.save();
      context.translate(image.x + image.width / 2, image.y + image.height / 2);
      context.rotate(image.rotation * Math.PI / 180);
      context.drawImage(element, -image.width / 2, -image.height / 2, image.width, image.height);
      context.restore();
    }
    for (const shape of shapes) {
      context.save(); context.translate(shape.x + shape.width / 2, shape.y + shape.height / 2); context.rotate((shape.rotation ?? 0) * Math.PI / 180); context.strokeStyle = shape.borderColor; context.fillStyle = shape.kind === 'whiteout' ? '#fff' : shape.color; context.lineWidth = shape.borderWidth;
      if (shape.kind === 'line') { context.beginPath(); context.moveTo(-shape.width / 2, 0); context.lineTo(shape.width / 2, 0); context.stroke(); }
      else if (shape.kind === 'ellipse') {
        context.beginPath(); context.ellipse(0, 0, shape.width / 2, shape.height / 2, 0, 0, Math.PI * 2);
        if (shape.color !== 'transparent') context.fill(); if (shape.borderColor !== 'transparent') context.stroke();
      } else {
        if (shape.kind === 'whiteout' || shape.kind === 'highlight' || shape.color !== 'transparent') context.fillRect(-shape.width / 2, -shape.height / 2, shape.width, shape.height);
        if (shape.kind === 'rectangle' && shape.borderColor !== 'transparent') context.strokeRect(-shape.width / 2, -shape.height / 2, shape.width, shape.height);
      }
      context.restore();
    }
    for (const run of runs) {
      if (!this.hasChanged(run)) continue;
      const x = run.originalText ? run.originalX : run.x;
      const y = run.originalText ? run.originalY : run.y;
      const width = this.sourceMaskWidth(run), height = this.sourceMaskHeight(run);
      const maskRotation = (run.originalRotation ?? 0) * Math.PI / 180;
      context.save(); context.translate(x + width / 2, y + height / 2); context.rotate(maskRotation);
      context.fillStyle = '#fff'; context.fillRect(-width / 2, -height / 2, width, height);
      if (run.backgroundColor && run.backgroundColor.toLowerCase() !== '#ffffff') { context.fillStyle = run.backgroundColor; context.fillRect(-width / 2, -height / 2, width, height); }
      context.restore();
      if (run.deleted || !run.text) continue;
      const font = `${run.italic ? 'italic ' : ''}${run.bold ? '700 ' : '400 '}${run.fontSize}px ${run.fontFamily}`;
      try { await window.document.fonts.load(font, run.text); } catch { /* use the browser's installed fallback */ }
      context.save(); context.translate(run.x + run.width / 2, run.y + run.height / 2); context.rotate((run.rotation ?? 0) * Math.PI / 180);
      context.font = font; context.fillStyle = run.color; context.textBaseline = 'alphabetic'; context.textAlign = run.textAlign;
      const anchorX = run.textAlign === 'center' ? 0 : run.textAlign === 'right' ? run.width / 2 : -run.width / 2;
      context.fillText(run.text, anchorX, -run.height / 2 + Math.min(run.height - 1, run.fontSize * (run.baselineAscent ?? 0.8)), run.width);
      context.restore();
    }
    return canvas;
  }

  private createZip(files: { name: string; data: Uint8Array }[]): Uint8Array {
    const local: Uint8Array[] = [], central: Uint8Array[] = [];
    let offset = 0;
    for (const file of files) {
      const name = new TextEncoder().encode(file.name), crc = this.crc32(file.data);
      const lh = new Uint8Array(30 + name.length), lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint32(14, crc, true); lv.setUint32(18, file.data.length, true); lv.setUint32(22, file.data.length, true); lv.setUint16(26, name.length, true); lh.set(name, 30);
      const ch = new Uint8Array(46 + name.length), cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint32(16, crc, true); cv.setUint32(20, file.data.length, true); cv.setUint32(24, file.data.length, true); cv.setUint16(28, name.length, true); cv.setUint32(42, offset, true); ch.set(name, 46);
      local.push(lh, file.data); central.push(ch); offset += lh.length + file.data.length;
    }
    const centralOffset = offset, centralSize = central.reduce((sum, part) => sum + part.length, 0), end = new Uint8Array(22), view = new DataView(end.buffer);
    view.setUint32(0, 0x06054b50, true); view.setUint16(8, files.length, true); view.setUint16(10, files.length, true); view.setUint32(12, centralSize, true); view.setUint32(16, centralOffset, true);
    return this.concatBytes([...local, ...central, end]);
  }

  private downloadBlob(blob: Blob, name: string, _type: string): void {
    const url = URL.createObjectURL(blob);
    const anchor = window.document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }

  private escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character] ?? character));
  }

  private crc32(data: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
    return (crc ^ 0xffffffff) >>> 0;
  }

  private concatBytes(parts: Uint8Array[]): Uint8Array {
    const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let offset = 0; for (const part of parts) { result.set(part, offset); offset += part.length; }
    return result;
  }

  async receiveToolDocument(
    event: { bytes: Uint8Array; fileName: string; pageNumber?: number; selectedPageNumbers?: number[] },
    options: { renderCurrentPage?: boolean; thumbnailPages?: readonly number[] } = {},
  ): Promise<void> {
    if (!event.bytes.length) return;
    const nextBytes = new Uint8Array(event.bytes);
    const nextPageNumber = event.pageNumber ?? Math.min(this.pageNumber, this.pageCount || 1);
    this.isLoading = true;
    this.status = 'Updating layered view from the selected tool…';
    this.renderTask?.cancel();
    await this.loadingTask?.destroy();
    try {
      const runtime = await this.getPdfJsRuntime();
      this.sourceBytes = nextBytes;
      this.fileName = event.fileName || this.fileName;
      // Keep nextBytes intact for source state while PDF.js owns this copy.
      this.loadingTask = runtime.getDocument({ data: nextBytes.slice() });
      this.document = await this.loadingTask.promise;
      this.pageCount = this.document.numPages;
      this.pageNumber = Math.min(nextPageNumber, this.pageCount) || 1;
      this.toolSelectedPageNumbers = new Set((event.selectedPageNumbers ?? []).filter(page => page >= 1 && page <= this.pageCount));
      if (!this.toolSelectedPageNumbers.size) this.toolSelectedPageNumbers.add(this.pageNumber);
      this.editsByPage.clear();
      this.imagesByPage.clear();
      this.shapesByPage.clear();
      this.fontStylesByPage.clear();
      this.undoStack.length = 0;
      this.redoStack.length = 0;
      this.editableRuns = [];
      this.selectedRunId = '';
      this.selectedImageId = '';
      this.selectedShapeId = '';
      this.isLoading = false;
      this.changeDetector.detectChanges();
      if (options.renderCurrentPage !== false) await this.renderCurrentPage();
      this.canvasWorkspace?.nativeElement.scrollTo({ top: 0, left: 0 });
      await this.renderPageThumbnails(options.thumbnailPages);
      this.toolEngineOutOfSync = false;
      this.status = 'Tool changes are applied to the layered view.';
    } catch (cause) {
      this.error = cause instanceof Error ? cause.message : 'Could not refresh the layered view.';
      this.status = '';
    } finally {
      this.isLoading = false;
    }
  }

  private async prepareToolAction(): Promise<{ bytes?: Uint8Array; pageNumber: number; selectedPageNumbers: number[] }> {
    this.saveCurrentPageEdits();
    const hasTextChanges = [...this.editsByPage.values()].some(pageRuns => pageRuns.some(run => this.hasChanged(run)));
    const hasChanges = hasTextChanges || [...this.imagesByPage.values()].some(images => images.length > 0)
      || [...this.shapesByPage.values()].some(shapes => shapes.length > 0);
    return {
      bytes: hasChanges ? await this.buildEditedPdfBytes() : this.toolEngineOutOfSync && this.sourceBytes ? new Uint8Array(this.sourceBytes) : undefined,
      pageNumber: this.pageNumber,
      selectedPageNumbers: [...this.toolSelectedPageNumbers],
    };
  }

  runLayeredHistory(action: 'undo' | 'redo' | string): void {
    if (action === 'undo' && this.undoStack.length) {
      this.redoStack.push(this.captureLayeredSnapshot());
      this.restoreLayeredSnapshot(this.undoStack.pop()!);
      return;
    }
    if (action === 'redo' && this.redoStack.length) {
      this.undoStack.push(this.captureLayeredSnapshot());
      this.restoreLayeredSnapshot(this.redoStack.pop()!);
      return;
    }
    void this.toolEngine?.applyHistoryFromLayeredRoute(action);
  }

  private recordLayeredHistory(): void {
    this.saveCurrentPageEdits();
    this.undoStack.push(this.captureLayeredSnapshot());
    if (this.undoStack.length > 80) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  private captureLayeredSnapshot(): LayeredSnapshot {
    this.saveCurrentPageEdits();
    const copyMap = <T extends object>(source: Map<number, T[]>): Map<number, T[]> =>
      new Map([...source].map(([page, values]) => [page, values.map(value => ({ ...value }))]));
    return {
      runs: copyMap(this.editsByPage), images: copyMap(this.imagesByPage), shapes: copyMap(this.shapesByPage),
      selectedRunId: this.selectedRunId, selectedImageId: this.selectedImageId, selectedShapeId: this.selectedShapeId,
    };
  }

  private restoreLayeredSnapshot(snapshot: LayeredSnapshot): void {
    const restoreMap = <T extends object>(target: Map<number, T[]>, source: Map<number, T[]>): void => {
      target.clear();
      for (const [page, values] of source) target.set(page, values.map(value => ({ ...value })));
    };
    restoreMap(this.editsByPage, snapshot.runs);
    restoreMap(this.imagesByPage, snapshot.images);
    restoreMap(this.shapesByPage, snapshot.shapes);
    this.editableRuns = this.editsByPage.get(this.pageNumber) ?? [];
    this.selectedRunId = snapshot.selectedRunId;
    this.selectedImageId = snapshot.selectedImageId;
    this.selectedShapeId = snapshot.selectedShapeId;
    this.changeDetector.detectChanges();
  }

  private async buildEditedPdfBytes(): Promise<Uint8Array> {
    if (!this.document) throw new Error('Open a PDF before exporting.');
    this.saveCurrentPageEdits();
    if (!this.sourceBytes?.length) throw new Error('The original PDF data is unavailable. Reopen the PDF and try again.');
    // Edit the original PDF pages in place. The previous export rendered every
    // page to PNG, which destroyed selectable text and vector content.
    const output = await PDFDocument.load(new Uint8Array(this.sourceBytes));
    output.registerFontkit(fontkit);
    const sourceFonts = new Map<string, PDFFont | null>();
    const pdfPages = output.getPages();
    for (let index = 1; index <= this.pageCount; index++) {
      const sourcePage = await this.document.getPage(index);
      const viewport = sourcePage.getViewport({ scale: 1, rotation: sourcePage.rotate });
      const pdfPage = pdfPages[index - 1];
      if (!pdfPage) continue;
      const backgroundHidden = this.backgroundHiddenPages.has(index);
      if (backgroundHidden) {
        const whitePage = this.viewportRectToPdf(viewport, 0, 0, viewport.width, viewport.height);
        pdfPage.drawRectangle({ ...whitePage, color: rgb(1, 1, 1) });
      }

      for (const run of this.editsByPage.get(index) ?? []) {
        if (!backgroundHidden && !this.hasChanged(run)) continue;
        if (backgroundHidden) {
          if (run.deleted || !run.text) continue;
        }
        const mask = this.viewportRectToPdf(viewport,
          run.originalText ? run.originalX : run.x,
          run.originalText ? run.originalY : run.y,
          run.originalText ? run.originalWidth : run.width,
          run.originalText ? run.originalHeight : run.height);
        const maskRotation = degrees(-sourcePage.rotate + (run.originalRotation ?? 0));
        if (!backgroundHidden && run.originalText) {
          pdfPage.drawRectangle({ ...mask, color: rgb(1, 1, 1), rotate: maskRotation });
          if (run.backgroundColor.toLowerCase() !== '#ffffff') {
            const background = this.pdfColor(run.backgroundColor);
            pdfPage.drawRectangle({ ...mask, rotate: maskRotation,
              ...(background.color ? { color: background.color, opacity: background.opacity } : {}) });
          }
        } else if (run.backgroundColorChanged) {
          // Only a background the user explicitly chose is painted for new
          // text or on a white-page replacement.
          const editedBackgroundBox = this.viewportRectToPdf(viewport, run.x, run.y, run.width,
            Math.max(run.height, run.fontSize * 1.25));
          const background = this.pdfColor(run.backgroundColor);
          pdfPage.drawRectangle({ x: editedBackgroundBox.x, y: editedBackgroundBox.y,
            width: editedBackgroundBox.width, height: editedBackgroundBox.height,
            rotate: degrees(-sourcePage.rotate + (run.rotation ?? 0)),
            ...(background.color ? { color: background.color, opacity: background.opacity } : {}) });
        }
        if (run.deleted || !run.text) continue;

        // Prefer the exact embedded PDF font when the user kept its face and
        // style. This keeps edited text as selectable vector text. Subset fonts
        // may not contain newly typed glyphs, so retain the visual fallback for
        // those cases and for explicitly chosen replacement families.
        const nativeFontKey = run.sourcePdfFontId && run.fontFamily === run.originalFontFamily &&
          run.bold === run.originalBold && run.italic === run.originalItalic
          ? `${index}:${run.sourcePdfFontId}` : '';
        let nativeFont = nativeFontKey ? sourceFonts.get(nativeFontKey) : undefined;
        if (nativeFontKey && nativeFont === undefined) {
          try {
            const sourceFont = sourcePage.commonObjs.get(run.sourcePdfFontId!) as
              { data?: ArrayBuffer | ArrayBufferView } | undefined;
            if (sourceFont?.data) {
              const fontBytes = ArrayBuffer.isView(sourceFont.data)
                ? new Uint8Array(sourceFont.data.buffer, sourceFont.data.byteOffset, sourceFont.data.byteLength)
                : new Uint8Array(sourceFont.data);
              nativeFont = await output.embedFont(fontBytes, { subset: true });
            } else {
              nativeFont = null;
            }
          } catch (error) {
            console.debug(`[PDF font] Could not reuse embedded font for edited text ${run.id}; using visual fallback.`, error);
            nativeFont = null;
          }
          sourceFonts.set(nativeFontKey, nativeFont);
        }

        if (nativeFont) {
          try {
            const baselineViewportY = run.y + run.fontSize * (run.baselineAscent ?? 0.8);
            const [baselinePdfX, baselinePdfY] = viewport.convertToPdfPoint(run.x, baselineViewportY);
            const fontSizePoints = run.fontSize * 72 / 96;
            const naturalWidth = nativeFont.widthOfTextAtSize(run.text, fontSizePoints);
            const alignedX = run.textAlign === 'center'
              ? baselinePdfX - naturalWidth / 2
              : run.textAlign === 'right' ? baselinePdfX - naturalWidth : baselinePdfX;
            const color = this.pdfColor(run.color);
            pdfPage.drawText(run.text, {
              x: alignedX,
              y: baselinePdfY,
              size: fontSizePoints,
              font: nativeFont,
              color: color.color ?? rgb(0, 0, 0),
              opacity: color.opacity,
              rotate: degrees(-sourcePage.rotate + (run.rotation ?? 0)),
            });
            continue;
          } catch (error) {
            console.debug(`[PDF font] Embedded font could not encode edited text ${run.id}; using visual fallback.`, error);
          }
        }

        // Rasterize only when the source font cannot represent this edit. The
        // original PDF page, vector artwork and untouched text remain native.
        const renderScale = 3;
        const textCanvas = window.document.createElement('canvas');
        textCanvas.width = Math.max(1, Math.ceil(run.width * renderScale));
        textCanvas.height = Math.max(1, Math.ceil(Math.max(run.height, run.fontSize * 1.4) * renderScale));
        const textContext = textCanvas.getContext('2d');
        if (!textContext) throw new Error('Could not create an edited text layer.');
        textContext.scale(renderScale, renderScale);
        textContext.font = `${run.italic ? 'italic ' : ''}${run.bold ? '700 ' : '400 '}${run.fontSize}px ${run.fontFamily}`;
        textContext.textBaseline = 'alphabetic';
        textContext.textAlign = run.textAlign;
        textContext.fillStyle = run.color;
        const anchorX = run.textAlign === 'center' ? run.width / 2 : run.textAlign === 'right' ? run.width : 0;
        textContext.fillText(run.text, anchorX, Math.min(run.height - 1, run.fontSize * (run.baselineAscent ?? 0.8)), run.width);
        const textBlob = await new Promise<Blob>((resolve, reject) => textCanvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Could not encode edited text.')), 'image/png'));
        const textImage = await output.embedPng(new Uint8Array(await textBlob.arrayBuffer()));
        const textBox = this.viewportRectToPdf(viewport, run.x, run.y, run.width, Math.max(run.height, run.fontSize * 1.4));
        pdfPage.drawImage(textImage, { x: textBox.x, y: textBox.y, width: textBox.width, height: textBox.height, rotate: degrees(-sourcePage.rotate + (run.rotation ?? 0)) });
        textCanvas.width = 1;
        textCanvas.height = 1;
      }

      for (const imageItem of this.imagesByPage.get(index) ?? []) {
        const encoded = imageItem.dataUrl.split(',')[1] ?? '';
        let imageDataUrl = imageItem.dataUrl;
        // PDF-lib does not embed WebP. Normalize it through the browser canvas
        // so pasted WebP images export instead of failing the whole PDF save.
        if (imageDataUrl.startsWith('data:image/webp')) {
          const imageElement = new Image();
          imageElement.src = imageDataUrl;
          await imageElement.decode();
          const canvas = window.document.createElement('canvas');
          canvas.width = imageElement.naturalWidth;
          canvas.height = imageElement.naturalHeight;
          const context = canvas.getContext('2d');
          if (!context) throw new Error('Could not prepare an inserted image for PDF export.');
          context.drawImage(imageElement, 0, 0);
          imageDataUrl = canvas.toDataURL('image/png');
        }
        const imageBytes = Uint8Array.from(atob(imageDataUrl.split(',')[1] ?? ''), character => character.charCodeAt(0));
        const image = imageDataUrl.startsWith('data:image/jpeg')
          ? await output.embedJpg(imageBytes)
          : await output.embedPng(imageBytes);
        const box = this.viewportRectToPdf(viewport, imageItem.x, imageItem.y, imageItem.width, imageItem.height);
        pdfPage.drawImage(image, { x: box.x, y: box.y, width: box.width, height: box.height, rotate: degrees(-sourcePage.rotate + imageItem.rotation) });
      }

      for (const shape of this.shapesByPage.get(index) ?? []) {
        const box = this.viewportRectToPdf(viewport, shape.x, shape.y, shape.width, shape.height);
        const fill = this.pdfColor(shape.color);
        const border = this.pdfColor(shape.borderColor);
        if (shape.kind === 'line') {
          const radians = (shape.rotation ?? 0) * Math.PI / 180;
          const centerX = shape.x + shape.width / 2, centerY = shape.y + shape.height / 2;
          const halfWidth = Math.cos(radians) * shape.width / 2, halfHeight = Math.sin(radians) * shape.width / 2;
          const start = viewport.convertToPdfPoint(centerX - halfWidth, centerY - halfHeight);
          const end = viewport.convertToPdfPoint(centerX + halfWidth, centerY + halfHeight);
          pdfPage.drawLine({ start: { x: start[0], y: start[1] }, end: { x: end[0], y: end[1] }, thickness: Math.max(1, shape.borderWidth), color: border.color, opacity: border.opacity });
        } else if (shape.kind === 'ellipse') {
          pdfPage.drawEllipse({ x: box.x + box.width / 2, y: box.y + box.height / 2, xScale: box.width / 2, yScale: box.height / 2, rotate: degrees(-sourcePage.rotate + (shape.rotation ?? 0)),
            borderColor: border.color, borderWidth: shape.borderWidth, color: fill.color, opacity: fill.opacity, borderOpacity: border.opacity });
        } else {
          pdfPage.drawRectangle({ x: box.x, y: box.y, width: box.width, height: box.height, rotate: degrees(-sourcePage.rotate + (shape.rotation ?? 0)),
            ...(fill.color ? { color: fill.color, opacity: fill.opacity } : {}),
            ...(shape.kind !== 'whiteout' && shape.kind !== 'highlight' ? { borderColor: border.color, borderWidth: shape.borderWidth, borderOpacity: border.opacity } : {}) });
        }
      }
      if (this.isSaving) this.taskProgress = Math.max(this.taskProgress, Math.round((index / Math.max(1, this.pageCount)) * 88));
    }
    if (this.isSaving) this.taskProgress = Math.max(this.taskProgress, 91);
    const saved = await output.save();
    const ownedBytes = new Uint8Array(saved.length);
    ownedBytes.set(saved);
    return ownedBytes;
  }

  private async logPdfJsPageContent(
    page: pdfjsLib.PDFPageProxy,
    runtime: typeof pdfjsLib,
    generation: number,
  ): Promise<void> {
    try {
      const [textResult, operatorsResult, annotationsResult] = await Promise.allSettled([
        page.getTextContent({ includeMarkedContent: true }),
        page.getOperatorList(),
        page.getAnnotations({ intent: 'display' }),
      ]);
      if (generation !== this.renderGeneration) return;

      const opsById = new Map<number, string>();
      for (const [name, id] of Object.entries(runtime.OPS as Record<string, number>)) {
        if (typeof id === 'number' && !opsById.has(id)) opsById.set(id, name);
      }
      const textContent = textResult.status === 'fulfilled' ? textResult.value : undefined;
      const operatorList = operatorsResult.status === 'fulfilled' ? operatorsResult.value : undefined;
      const operatorRows = operatorList?.fnArray.map((id, index) => ({
        index,
        operation: opsById.get(id) ?? `unknown(${id})`,
        args: operatorList.argsArray[index],
      })) ?? [];
      const imageOperations = operatorRows.filter(row => /image|jpeg/i.test(row.operation));
      const vectorOperations = operatorRows.filter(row => /path|curve|moveTo|lineTo|rectangle|fill|stroke|clip|pattern|shading/i.test(row.operation));
      const colorOperations = operatorRows.filter(row => /color|gray|rgb|cmyk|pattern/i.test(row.operation));

      const summarizeObject = (id: string, value: unknown) => {
        const object = value && typeof value === 'object' ? value as Record<string, unknown> : {};
        const data = object['data'];
        const bitmap = object['bitmap'] as { width?: number; height?: number } | undefined;
        return {
          id,
          type: (value as { constructor?: { name?: string } } | null)?.constructor?.name ?? typeof value,
          width: object['width'] ?? bitmap?.width,
          height: object['height'] ?? bitmap?.height,
          dataBytes: ArrayBuffer.isView(data) ? data.byteLength : undefined,
          pixelDataType: data && typeof data === 'object' ? (data as { constructor?: { name?: string } }).constructor?.name : undefined,
          pixelDataBytes: ArrayBuffer.isView(data) ? data.byteLength : undefined,
          softMask: object['smask'] ?? object['mask'] ?? object['alpha'],
          keys: Object.keys(object).join(', '),
          value,
        };
      };
      const listResolvedObjects = (objects: unknown): [string, unknown][] => {
        if (!objects || typeof (objects as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function') return [];
        try { return Array.from(objects as Iterable<[string, unknown]>); } catch { return []; }
      };
      const pageObjects = listResolvedObjects(page.objs)
        .map(([id, value]) => summarizeObject(id, value));
      const sharedObjects = listResolvedObjects(page.commonObjs)
        .map(([id, value]) => summarizeObject(id, value));
      const imageResources = imageOperations.map(operation => {
        const args = Array.isArray(operation.args) ? operation.args : [operation.args];
        const resourceIds = args.filter((value): value is string => typeof value === 'string' && page.objs.has(value));
        const resources = resourceIds.flatMap(id => {
          try { return [summarizeObject(id, page.objs.get(id))]; } catch { return []; }
        });
        const inlineImages = args.flatMap((value, index) =>
          value && typeof value === 'object' ? [summarizeObject(`inline-op-${operation.index}-arg-${index}`, value)] : []);
        return { index: operation.index, operation: operation.operation, args, resources, inlineImages };
      });
      const viewport = page.getViewport({ scale: 1, rotation: page.rotate });
      const imagePlacements: Array<Record<string, unknown>> = [];
      const vectorOperationsWithState: Array<Record<string, unknown>> = [];
      let ctm = [1, 0, 0, 1, 0, 0];
      const ctmStack: number[][] = [];
      let fillColorState: unknown;
      let strokeColorState: unknown;
      const colorStack: Array<{ fill: unknown; stroke: unknown }> = [];
      const multiplyMatrices = (left: number[], right: number[]) => [
        left[0] * right[0] + left[2] * right[1], left[1] * right[0] + left[3] * right[1],
        left[0] * right[2] + left[2] * right[3], left[1] * right[2] + left[3] * right[3],
        left[0] * right[4] + left[2] * right[5] + left[4], left[1] * right[4] + left[3] * right[5] + left[5],
      ];
      for (const operation of operatorRows) {
        if (operation.operation === 'save') {
          ctmStack.push([...ctm]);
          colorStack.push({ fill: fillColorState, stroke: strokeColorState });
        } else if (operation.operation === 'restore') {
          ctm = ctmStack.pop() ?? [1, 0, 0, 1, 0, 0];
          const colors = colorStack.pop();
          fillColorState = colors?.fill;
          strokeColorState = colors?.stroke;
        }
        else if (operation.operation === 'transform') {
          const args = Array.isArray(operation.args) ? operation.args : [];
          const matrix = Array.isArray(args[0]) ? args[0] as number[] : args as number[];
          if (matrix.length >= 6 && matrix.slice(0, 6).every(Number.isFinite)) ctm = multiplyMatrices(ctm, matrix);
        }
        if (/fill.*(color|rgb|gray|cmyk)|setFillColor|setNonstrokingcolor/i.test(operation.operation)) fillColorState = operation.args;
        if (/stroke.*(color|rgb|gray|cmyk)|setStrokeColor|setStrokingcolor/i.test(operation.operation)) strokeColorState = operation.args;
        if (/moveTo|lineTo|curve|rectangle|fill|stroke|paintPattern|showText|showSpacedText/i.test(operation.operation)) {
          vectorOperationsWithState.push({
            ...operation,
            ctm: [...ctm],
            activeFillColor: fillColorState,
            activeStrokeColor: strokeColorState,
          });
        }
        if (!/image|jpeg/i.test(operation.operation)) continue;
        const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => ({
          x: ctm[0] * x + ctm[2] * y + ctm[4],
          y: ctm[1] * x + ctm[3] * y + ctm[5],
        }));
        const x = Math.min(...corners.map(point => point.x));
        const y = Math.min(...corners.map(point => point.y));
        const width = Math.max(...corners.map(point => point.x)) - x;
        const height = Math.max(...corners.map(point => point.y)) - y;
        const coverage = width * height / Math.max(1, viewport.width * viewport.height);
        imagePlacements.push({
          index: operation.index,
          operation: operation.operation,
          args: operation.args,
          ctm: [...ctm],
          estimatedBounds: { x, y, width, height },
          estimatedPageCoverage: Number(coverage.toFixed(4)),
          likelyBackgroundCandidate: coverage >= 0.5 && operation.index <= operatorRows.length * 0.2,
        });
      }
      const markedContent = textContent?.items.filter(item => 'type' in item) ?? [];

      console.groupCollapsed(`[PDF.js diagnostics] Page ${page.pageNumber}`);
      console.log('Text content and font styles:', textContent ?? textResult);
      if (textContent) console.table(textContent.items.map((item, index) => ({ index, ...(item as object) })));
      console.log('Marked-content and structure entries:', markedContent);
      console.log('Page operator list:', operatorList ?? operatorsResult);
      console.table(operatorRows);
      console.log('Image operators:', imageOperations);
      console.log('Image resources and inline image data:', imageResources);
      console.log('Estimated image placement and background candidates:', imagePlacements);
      console.log('Resolved page objects (includes image resources):', pageObjects);
      console.log('Resolved shared objects (often fonts):', sharedObjects);
      console.log('Vector path, fill, stroke, and pattern operations:', vectorOperations);
      console.log('Vector and text drawing operations with tracked color state:', vectorOperationsWithState);
      console.log('Color and graphics-state color operations:', colorOperations);
      console.log('Annotations:', annotationsResult.status === 'fulfilled' ? annotationsResult.value : annotationsResult);
      if (textResult.status === 'rejected') console.warn('Could not read PDF.js text content:', textResult.reason);
      if (operatorsResult.status === 'rejected') console.warn('Could not read PDF.js operator list:', operatorsResult.reason);
      if (annotationsResult.status === 'rejected') console.warn('Could not read PDF.js annotations:', annotationsResult.reason);
      console.groupEnd();
    } catch (error) {
      console.warn(`[PDF.js diagnostics] Could not inspect page ${page.pageNumber}:`, error);
    }
  }

  private viewportRectToPdf(viewport: any, x: number, y: number, width: number, height: number): { x: number; y: number; width: number; height: number } {
    const points = [
      viewport.convertToPdfPoint(x, y), viewport.convertToPdfPoint(x + width, y),
      viewport.convertToPdfPoint(x, y + height), viewport.convertToPdfPoint(x + width, y + height),
    ];
    const xs = points.map(point => point[0]);
    const ys = points.map(point => point[1]);
    const left = Math.min(...xs), bottom = Math.min(...ys);
    return { x: left, y: bottom, width: Math.max(...xs) - left, height: Math.max(...ys) - bottom };
  }

  private pdfColor(value: string): { color?: ReturnType<typeof rgb>; opacity: number } {
    if (!value || value === 'transparent') return { opacity: 0 };
    const raw = value.replace('#', '');
    if (!/^(?:[0-9a-f]{6}|[0-9a-f]{8})$/i.test(raw)) return { color: rgb(0, 0, 0), opacity: 1 };
    return {
      color: rgb(parseInt(raw.slice(0, 2), 16) / 255, parseInt(raw.slice(2, 4), 16) / 255, parseInt(raw.slice(4, 6), 16) / 255),
      opacity: raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1,
    };
  }

  private saveCurrentPageEdits(): void {
    if (this.editableRuns.length) this.editsByPage.set(this.pageNumber, this.editableRuns.map(run => ({ ...run })));
  }
private async renderCurrentPage(): Promise<void> {
    const canvas = this.pageCanvas?.nativeElement;
    if (!canvas || !this.document) return;
    // Capture unsaved edits before zooming/re-rendering the current page.
    this.saveCurrentPageEdits();
    const generation = ++this.renderGeneration;
    this.renderTask?.cancel();

    const page = await this.document.getPage(this.pageNumber);
    if (generation !== this.renderGeneration) return;

    const runtime = await this.getPdfJsRuntime();
    const rotation = page.rotate;
    const unitViewport = page.getViewport({ scale: 1, rotation });
    this.pageSize = { width: unitViewport.width, height: unitViewport.height };

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const renderScale = this.zoom * dpr;
    const viewport = page.getViewport({ scale: renderScale, rotation });

    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    canvas.style.width = `${unitViewport.width * this.zoom}px`;
    canvas.style.height = `${unitViewport.height * this.zoom}px`;

    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Could not create a PDF page canvas.');

    const task = page.render({ canvas, canvasContext: context, viewport });
    this.renderTask = task;
    try {
      await task.promise;
    } catch (cause) {
      if (!(cause instanceof Error) || cause.name !== 'RenderingCancelledException') throw cause;
    } finally {
      if (this.renderTask === task) this.renderTask = undefined;
    }
    if (generation !== this.renderGeneration) return;

    void this.logPdfJsPageContent(page, runtime, generation);

    // The edit map is the per-page source of truth. Re-extracting after a page
    // switch would replace the user's edited runs with the original PDF text.
    if (this.editsByPage.has(this.pageNumber)) {
      this.editableRuns = this.editsByPage.get(this.pageNumber) ?? [];
      return;
    }

    const content = await page.getTextContent();
    const fontNames = [...new Set(
      content.items
        .map(candidate => (candidate as { fontName?: string }).fontName)
        .filter((fontName): fontName is string => Boolean(fontName))
    )];

    const loadedFontFamilies = new Map(
      await Promise.all(
        fontNames.map(async fontName => [fontName, await this.loadPdfJsFontFace(page, fontName)] as const)
      )
    );
    if (generation !== this.renderGeneration) return;

    const sampleContext = canvas.getContext('2d', { willReadFrequently: true });

    this.editableRuns = content.items.flatMap((candidate, index) => {
      const item = candidate as {
        str?: string;
        transform?: number[];
        width?: number;
        height?: number;
        fontName?: string;
      };
      if (typeof item.str !== 'string' || !item.str.trim() || !item.transform || item.transform.length < 6) {
        return [];
      }

      const transform = runtime.Util.transform(unitViewport.transform, item.transform);
      const measuredFontSize = Math.hypot(transform[2], transform[3]);
      const fontSize = Number.isFinite(measuredFontSize) && measuredFontSize > 0.1
        ? measuredFontSize
        : Math.max(0.1, item.height ?? 1);

      const style = (item.fontName ? content.styles[item.fontName] : undefined) as
        { fontFamily?: string; ascent?: number; descent?: number } | undefined;

      let embeddedFont: { bold?: boolean; black?: boolean; italic?: boolean; loadedName?: string; name?: string } | undefined;
      try {
        embeddedFont = item.fontName ? page.commonObjs.get(item.fontName) : undefined;
      } catch {
        /* font flags fall back to the PDF font name */
      }

      const sourceFontName =
        embeddedFont?.name?.replace(/^[A-Z]{6}\+/, '') ||
        style?.fontFamily ||
        item.fontName;

      const family =
        loadedFontFamilies.get(item.fontName ?? '') ??
        this.availablePdfFontFamily(style?.fontFamily) ??
        this.availablePdfFontFamily(embeddedFont?.name?.replace(/^[A-Z]{6}\+/, '')) ??
        this.availablePdfFontFamily(item.fontName) ??
        'Arial, sans-serif';

      const fontIdentity = `${embeddedFont?.name ?? ''} ${style?.fontFamily ?? ''} ${item.fontName ?? ''}`;
      const namedBold = /bold|black|heavy|demi|semi|extra[- ]?bold/i.test(fontIdentity);
      const namedRegular = /(?:^|[-_\s])(regular|normal|book)(?:$|[-_\s])/i.test(fontIdentity);
      const sourceBold =
        typeof embeddedFont?.bold === 'boolean' || typeof embeddedFont?.black === 'boolean'
          ? Boolean(embeddedFont.bold || embeddedFont.black)
          : namedBold
            ? true
            : namedRegular
              ? false
              : undefined;
      const sourceItalic =
        typeof embeddedFont?.italic === 'boolean'
          ? embeddedFont.italic
          : /italic|oblique/i.test(fontIdentity)
            ? true
            : undefined;

      const runBold = sourceBold ?? false;
      const runItalic = sourceItalic ?? false;
      const text = item.str.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/g, ' ');

      const metrics = this.measurePdfTextMetrics(family, fontSize, runBold ? '700' : '400', style);
      const ascentPx = fontSize * metrics.ascent;
      const descentPx = fontSize * Math.abs(metrics.descent || 0.2);
      const boxHeight = Math.ceil(Math.max(item.height ?? 0, fontSize * 1.25, metrics.lineHeight * fontSize, ascentPx + descentPx));

      // TextContent.width already includes the run's font size. Use only the
      // horizontal-to-vertical transform ratio for non-uniform scaling; using
      // the full horizontal vector multiplies the font size a second time.
      const horizontalToVerticalScale = Math.hypot(transform[0], transform[1]) / Math.max(fontSize, 0.1);
      const pdfWidth = (item.width ?? text.length * fontSize * 0.5) * horizontalToVerticalScale;
      const measureCanvas = window.document.createElement('canvas');
      const measureContext = measureCanvas.getContext('2d');
      if (measureContext) {
        measureContext.font = `${runItalic ? 'italic ' : ''}${runBold ? '700 ' : '400 '}${fontSize}px ${family}`;
      }
      const browserWidth = measureContext?.measureText(text).width ?? 0;
      // Keep short PDF runs close to their real glyph width. A fixed 24px
      // floor made tiny labels such as "0.00" visibly too wide at page zoom.
      const width = Math.ceil(Math.max(1, pdfWidth, browserWidth + 2));

      const runX = transform[4];
      const baselineY = transform[5];
      // PDF.js reports the text baseline. For small text, use the source font
      // ascent so the editor box starts where the glyphs start; for larger
      // text, retain the measured two-pixel adjustment used by the editor.
      const largeFontTopAdjustment = fontSize > 12 ? 2 : 0;
      const runY = baselineY - (fontSize > 12 ? fontSize : ascentPx) - largeFontTopAdjustment;

      // Sample using the actual glyph box (top = baseline - ascent), not `height` offset.
      const sampleTop = Math.max(0, runY);
      const backgroundColor = sampleContext
        ? this.sampleRenderedBackgroundColor(sampleContext, runX, sampleTop, width, boxHeight, renderScale)
        : '#ffffff';
      const color = sampleContext
        ? this.sampleRenderedTextColor(sampleContext, runX, sampleTop, width, boxHeight, renderScale, backgroundColor)
        : '#111111';

      const run: EditableTextRun = {
        id: `${this.pageNumber}-${index}`,
        page: this.pageNumber,
        text,
        originalText: text,
        x: runX,
        y: runY,
        originalX: runX,
        originalY: runY,
        width,
        originalWidth: width,
        height: boxHeight,
        originalHeight: boxHeight,
        fontSize,
        originalFontSize: fontSize,
        sourceFontName,
        sourcePdfFontId: item.fontName,
        sourceBold,
        sourceItalic,
        baselineAscent: metrics.ascent,
        baselineDescent: metrics.descent,
        lineHeight: metrics.lineHeight,
        fontFamily: family,
        originalFontFamily: family,
        color,
        originalColor: color,
        backgroundColor,
        originalBackgroundColor: backgroundColor,
        bold: runBold,
        originalBold: runBold,
        italic: runItalic,
        originalItalic: runItalic,
        textAlign: 'left',
        originalTextAlign: 'left',
      };
      return [run];
    });

    this.applyPdfFontStyles(this.editableRuns);
    const nativeRuns = this.editableRuns;

    const whiteBackgroundPage = this.isPredominantlyWhitePage(canvas);
    let ocrRuns: EditableTextRun[] = [];
    if (whiteBackgroundPage) {
      this.status = nativeRuns.length
        ? `Comparing PDF text with OCR on white page ${this.pageNumber}…`
        : `No selectable text found on white page ${this.pageNumber}. Running OCR…`;
      this.changeDetector.detectChanges();
      ocrRuns = await this.recognizeScannedPage(canvas, sampleContext, this.pageNumber, renderScale);
      if (generation !== this.renderGeneration) return;
    }

    const decision = whiteBackgroundPage
      ? this.reconcilePdfTextAndOcr(nativeRuns, ocrRuns)
      : { runs: nativeRuns, source: nativeRuns.length ? ('native' as const) : ('none' as const), refined: false };

    this.editableRuns = decision.runs;
    // Only apply PDF font-style baseline re-anchoring to native runs, not OCR boxes.
    if (decision.source === 'native' && decision.refined) {
      this.applyPdfFontStyles(this.editableRuns);
    }

    this.status = !whiteBackgroundPage && !nativeRuns.length
      ? `OCR regeneration skipped on non-white page ${this.pageNumber}; the page may contain artwork or a textured scan.`
      : decision.source === 'native'
        ? `Using PDF.js text and styling${decision.refined ? '; OCR refined matching text positions' : ''} on page ${this.pageNumber}.`
        : decision.source === 'ocr'
          ? `Using OCR text and positions on page ${this.pageNumber}; review recognition before exporting.`
          : `No readable text found on page ${this.pageNumber}.`;

    console.info(`[Text source decision] Page ${this.pageNumber}:`, {
      source: decision.source,
      refinedPositions: decision.refined,
      nativeRunCount: nativeRuns.length,
      ocrRunCount: ocrRuns.length,
      averageOcrConfidence: ocrRuns.length
        ? Number((ocrRuns.reduce((sum, run) => sum + (run.ocrConfidence ?? 0), 0) / ocrRuns.length).toFixed(1))
        : 0,
    });

    console.groupCollapsed(`[Layered editor] Extracted text layer — page ${this.pageNumber}`);
    console.table(this.editableRuns.map(run => ({
      text: run.text,
      x: Number(run.x.toFixed(2)),
      y: Number(run.y.toFixed(2)),
      width: Math.ceil(run.width),
      height: Number(run.height.toFixed(2)),
      sourceFontName: run.sourceFontName ?? 'unidentified',
      editorFontFamily: run.fontFamily,
      fontSizeCssPx: Number(run.fontSize.toFixed(2)),
      fontSizePt: this.fontSizeInPoints(run),
      bold: run.bold,
      italic: run.italic,
      color: run.color,
    })));
    console.groupEnd();

    this.editsByPage.set(this.pageNumber, this.editableRuns.map(run => ({ ...run })));
  }

  private async recognizeScannedPage(
    canvas: HTMLCanvasElement,
    renderedPageContext: CanvasRenderingContext2D | null,
    pageNumber: number,
    renderScale: number,
  ): Promise<EditableTextRun[]> {
    try {
      const recognized = await this.ocrService.recognize(canvas, `pdf-page-${pageNumber}`);
      const scale = Math.max(0.1, renderScale);
      return recognized.map((item, index) => {
        // Tesseract boxes describe visible glyphs, which are shorter than the
        // CSS em box. Compensate so OCR text does not look undersized in edit mode.
        const fontSize = Math.max(5, (item.height * 1.2) / scale);
        const x = item.x / scale;
        const y = item.y / scale;
        const width = Math.ceil(Math.max(24, item.width / scale));
        const height = Math.ceil(Math.max(fontSize * 1.25, item.height / scale));
        const text = item.text;
        const backgroundColor = renderedPageContext
          ? this.sampleRenderedBackgroundColor(renderedPageContext, x, y, width, height, scale)
          : '#ffffff';
        const color = renderedPageContext
          ? this.sampleRenderedTextColor(renderedPageContext, x, y, width, height, scale, backgroundColor)
          : '#111111';
        const run: EditableTextRun = {
          id: `ocr-${pageNumber}-${index}`, page: pageNumber, text, originalText: text,
          x, y, originalX: x, originalY: y, width, originalWidth: width, height, originalHeight: height,
          fontSize, originalFontSize: fontSize, baselineAscent: 0.8, baselineDescent: 0.2, lineHeight: 1.15,
          fontFamily: 'Arial, sans-serif', originalFontFamily: 'Arial, sans-serif',
          color, originalColor: color,
          backgroundColor, originalBackgroundColor: backgroundColor,
          bold: false, originalBold: false, italic: false, originalItalic: false,
          textAlign: 'left', originalTextAlign: 'left',
          ocrConfidence: item.confidence,
        };
        this.resizeRunForText(run);
        return run;
      });
    } catch (error) {
      console.warn(`[Layered editor] OCR failed on page ${pageNumber}:`, error);
      return [];
    }
  }

  private reconcilePdfTextAndOcr(
    nativeRuns: EditableTextRun[],
    ocrRuns: EditableTextRun[],
  ): { runs: EditableTextRun[]; source: 'native' | 'ocr' | 'none'; refined: boolean } {
    if (!nativeRuns.length) return { runs: ocrRuns, source: ocrRuns.length ? 'ocr' : 'none', refined: false };
    if (!ocrRuns.length) return { runs: nativeRuns, source: 'native', refined: false };

    const nativeText = nativeRuns.map(run => run.text).join(' ');
    const ocrText = ocrRuns.map(run => run.text).join(' ');
    const normalized = (value: string) => value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    const nativeNormalized = normalized(nativeText);
    const ocrNormalized = normalized(ocrText);
    const averageConfidence = ocrRuns.reduce((sum, run) => sum + (run.ocrConfidence ?? 0), 0) / ocrRuns.length;
    const nativeUsefulCharacters = (nativeText.match(/[\p{L}\p{N}]/gu) ?? []).length;
    const ocrUsefulCharacters = (ocrText.match(/[\p{L}\p{N}]/gu) ?? []).length;
    const suspiciousNativeCharacters = (nativeText.match(/[\uE000-\uF8FF\uFFFD]/g) ?? []).length;
    const nativeQuality = nativeText.length ? 1 - suspiciousNativeCharacters / nativeText.length : 0;
    const nativeTextLooksBroken = nativeQuality < 0.65 || nativeUsefulCharacters < 3;
    const OCR_IS_CLEARLY_BETTER = averageConfidence >= 82
      && ocrUsefulCharacters >= Math.max(5, nativeUsefulCharacters * 1.5)
      && nativeTextLooksBroken;
    if (OCR_IS_CLEARLY_BETTER) return { runs: ocrRuns, source: 'ocr', refined: false };

    // Use OCR geometry only for a high-confidence, near-exact line match.
    // The PDF.js string, font, weight, size, and sampled color stay authoritative.
    let refined = false;
    const usedOcrRuns = new Set<EditableTextRun>();
    for (const native of nativeRuns) {
      const sourceText = normalized(native.text);
      if (sourceText.length < 3) continue;
      const match = ocrRuns
        .filter(candidate => !usedOcrRuns.has(candidate) && (candidate.ocrConfidence ?? 0) >= 78)
        .map(candidate => {
          const candidateText = normalized(candidate.text);
          const similarity = sourceText === candidateText ? 1
            : sourceText.includes(candidateText) || candidateText.includes(sourceText)
              ? Math.min(sourceText.length, candidateText.length) / Math.max(sourceText.length, candidateText.length)
              : 0;
          const distance = Math.hypot(
            native.x + native.width / 2 - (candidate.x + candidate.width / 2),
            native.y + native.height / 2 - (candidate.y + candidate.height / 2),
          );
          return { candidate, similarity, distance };
        })
        .filter(item => item.similarity >= 0.9 && item.distance <= Math.max(18, native.height * 2))
        .sort((a, b) => b.similarity - a.similarity || a.distance - b.distance)[0];
      if (!match) continue;
      usedOcrRuns.add(match.candidate);
      const geometry = match.candidate;
      native.x = native.originalX = geometry.x;
      native.y = native.originalY = geometry.y;
      native.width = native.originalWidth = geometry.width;
      native.height = native.originalHeight = geometry.height;
      refined = true;
    }
    return { runs: nativeRuns, source: 'native', refined };
  }


  private applyPdfFontStyles(runs: EditableTextRun[]): void {
    const styles = this.fontStylesByPage.get(this.pageNumber) ?? [];
    if (!styles.length) return;

    for (const run of runs) {
      const runText = this.normalizeStyleText(run.text);
      const runCenterY = run.y + run.height / 2;

      const match = styles
        .map(style => {
          const styleText = this.normalizeStyleText(style.text);
          const styleCenterY = style.y + style.height / 2;
          const yDistance = Math.abs(runCenterY - styleCenterY);

          const xOverlap = Math.max(
            0,
            Math.min(run.x + run.width, style.x + style.width) - Math.max(run.x, style.x)
          );
          const xUnion = Math.max(
            1,
            Math.max(run.x + run.width, style.x + style.width) - Math.min(run.x, style.x)
          );
          const overlapIoU = xOverlap / xUnion;

          const textMatch =
            runText.length > 1 &&
            styleText.length > 1 &&
            (styleText.includes(runText) || runText.includes(styleText));

          const score =
            overlapIoU * 30 -
            yDistance * 10 +
            (textMatch ? 25 : 0);

          return { style, score, yDistance, xOverlap };
        })
        .filter(candidate => {
          const maxH = Math.max(run.height, candidate.style.height, 1);
          return candidate.yDistance <= maxH * 0.6 && candidate.xOverlap > 0;
        })
        .sort((a, b) => b.score - a.score)[0];

      if (!match) continue;

      const prevAscent = run.baselineAscent ?? 0.8;
      const pdfBaseline = run.y + run.fontSize * prevAscent;

      run.bold = run.sourceBold ?? /bold|black|heavy|demi|semi/i.test(match.style.fontWeight);
      run.italic = run.sourceItalic ?? /italic|oblique/i.test(match.style.fontStyle);

      if (
        /^(Arial|sans-serif|serif|monospace)(?:,|$)/i.test(run.fontFamily) &&
        match.style.fontFamily &&
        !/^(serif|sans-serif|monospace)$/i.test(match.style.fontFamily)
      ) {
        run.fontFamily = match.style.fontFamily;
      }

      const metrics = this.measurePdfTextMetrics(
        run.fontFamily,
        run.fontSize,
        run.bold ? '700' : '400'
      );

      run.baselineAscent = metrics.ascent;
      run.baselineDescent = metrics.descent;
      run.lineHeight = metrics.lineHeight;

      // Re-anchor Y from the preserved baseline so font metric swaps don't drift vertically.
      run.y = pdfBaseline - run.fontSize * metrics.ascent;
      run.height = run.fontSize * metrics.lineHeight;

      run.originalY = run.y;
      run.originalHeight = run.height;
      run.originalBold = run.bold;
      run.originalItalic = run.italic;
      run.originalFontFamily = run.fontFamily;
    }
  }


  private normalizeStyleText(value: string): string {
    return value.replace(/[\u0000-\u001f\ufffd\s]/g, '').toLocaleLowerCase();
  }

  private pdfJsFontFamily(value?: string): string | undefined {
    if (!value) return undefined;
    const firstFamily = value.split(',')[0]?.trim().replace(/^(["'])(.*)\1$/, '$2');
    if (!firstFamily || /^(serif|sans-serif|monospace|cursive|fantasy|system-ui)$/i.test(firstFamily)
      || /^g_[a-z0-9]+_f\d+$/i.test(firstFamily)) return undefined;
    return firstFamily;
  }

  private availablePdfFontFamily(value?: string): string | undefined {
    const family = this.pdfJsFontFamily(value);
    if (!family) return undefined;
    const lower = family.toLowerCase();
    if (/helvetica/.test(lower)) return 'Helvetica, Arial, sans-serif';
    if (/arial/.test(lower)) return 'Arial, sans-serif';
    if (/times|cambria|georgia/.test(lower)) return 'Times New Roman, Georgia, serif';
    if (/courier|mono/.test(lower)) return 'Courier New, Courier, monospace';
    const safeFamily = family.replace(/["\\]/g, '');
    return window.document.fonts.check(`12px "${safeFamily}"`) ? family : undefined;
  }

  private loadPdfJsFontFace(page: pdfjsLib.PDFPageProxy, fontName: string): Promise<string | undefined> {
    let fonts = this.loadedPdfFonts.get(page.commonObjs);
    if (!fonts) {
      fonts = new Map();
      this.loadedPdfFonts.set(page.commonObjs, fonts);
    }
    const existing = fonts.get(fontName);
    if (existing) return existing;

    const loading = (async (): Promise<string | undefined> => {
      try {
        const font = page.commonObjs.get(fontName) as {
          loadedName?: string;
          name?: string;
          data?: ArrayBuffer | ArrayBufferView;
          bold?: boolean;
          italic?: boolean;
        } | undefined;
        if (!font?.loadedName || !font.data || typeof FontFace === 'undefined') return undefined;
        const fontData = ArrayBuffer.isView(font.data)
          ? font.data.buffer.slice(font.data.byteOffset, font.data.byteOffset + font.data.byteLength)
          : font.data;
        const face = new FontFace(font.loadedName, fontData as ArrayBuffer, {
          // The embedded subset already contains the PDF's actual glyph
          // weight/style. Expose it for requested CSS weights without asking
          // the browser to synthesize another bold/italic variant.
          weight: '100 900',
          style: 'normal',
        });
        await face.load();
        window.document.fonts.add(face);
        const label = (font.name || font.loadedName).replace(/^[A-Z]{6}\+/, '');
        if (!this.embeddedPdfFonts.some(existing => existing.family === font.loadedName)) {
          this.embeddedPdfFonts = [...this.embeddedPdfFonts, { family: font.loadedName, label }];
        }
        return font.loadedName;
      } catch (error) {
        console.debug(`[PDF font] Could not register embedded font ${fontName}; using a resolvable named font or Arial.`, error);
        return undefined;
      }
    })();
    fonts.set(fontName, loading);
    return loading;
  }

  private measurePdfTextMetrics(
    family: string,
    fontSize: number,
    fontWeight: string,
    style?: { ascent?: number; descent?: number },
  ): { ascent: number; descent: number; lineHeight: number } {
    let ascent = Number.isFinite(style?.ascent) ? Math.max(0, style!.ascent!) : 0.8;
    let descent = Number.isFinite(style?.descent) ? Math.abs(style!.descent!) : 0.2;
    const canvas = window.document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (context) {
      context.font = `${fontWeight} ${fontSize}px ${family}`;
      const metrics = context.measureText('Ag');
      // Actual glyph bounds (for "Ag") are shorter than the font's baseline
      // metrics. Using them to place the editable box caused a size-proportional
      // vertical drift, especially for large text. Keep PDF.js ascent/descent
      // when present; use the font box metrics only as a fallback.
      if (!Number.isFinite(style?.ascent) && metrics.fontBoundingBoxAscent > 0) {
        ascent = metrics.fontBoundingBoxAscent / fontSize;
      }
      if (!Number.isFinite(style?.descent) && metrics.fontBoundingBoxDescent > 0) {
        descent = metrics.fontBoundingBoxDescent / fontSize;
      }
    }
    ascent = Math.min(1.5, Math.max(0.5, ascent));
    descent = Math.min(0.5, Math.max(0.05, descent));
    const lineHeight = Math.min(2, Math.max(0.9, ascent + descent));
    return { ascent, descent, lineHeight };
  }

  private sampleRenderedTextColor(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
    scale: number,
    backgroundColor = '#ffffff',
  ): string {
    const canvas = context.canvas;
    const left = Math.max(0, Math.floor((x - 1) * scale));
    const top = Math.max(0, Math.floor((y - 1) * scale));
    const right = Math.min(canvas.width, Math.ceil((x + width + 1) * scale));
    const bottom = Math.min(canvas.height, Math.ceil((y + height + 1) * scale));
    if (right <= left || bottom <= top) return '#111111';

    const crop = window.document.createElement('canvas');
    crop.width = right - left;
    crop.height = bottom - top;
    const cropContext = crop.getContext('2d', { willReadFrequently: true });
    if (cropContext) cropContext.drawImage(context.canvas, left, top, crop.width, crop.height, 0, 0, crop.width, crop.height);
    if (cropContext) {
      try {
        const background = this.colorHexToRgb(backgroundColor);
        const image = cropContext.getImageData(0, 0, crop.width, crop.height);
        const inkColors = new Map<number, number>();
        for (let index = 0; index < image.data.length; index += 4) {
          const red = image.data[index], green = image.data[index + 1], blue = image.data[index + 2];
          const distance = Math.hypot(red - background.r, green - background.g, blue - background.b);
          if (image.data[index + 3] < 128 || distance < 24) {
            image.data[index + 3] = 0;
            continue;
          }
          const key = (red << 16) | (green << 8) | blue;
          inkColors.set(key, (inkColors.get(key) ?? 0) + 1);
        }
        cropContext.putImageData(image, 0, 0);
        const palette = getPaletteSync(crop, {
          colorCount: 8,
          quality: 1,
          ignoreWhite: false,
          alphaThreshold: 128,
          colorSpace: 'rgb',
        }) ?? [];
        const foreground = palette
          .map(color => ({ color, rgb: color.rgb() }))
          .filter(({ rgb }) => Math.hypot(rgb.r - background.r, rgb.g - background.g, rgb.b - background.b) >= 24)
          .sort((a, b) => b.color.population - a.color.population)[0];
        if (foreground) {
          // ColorThief finds the dominant foreground cluster; map it back to
          // the most frequent real opaque pixel so flat PDF ink stays exact.
          const target = foreground.rgb;
          const sampledPixels = [...inkColors.entries()].map(([key, population]) => {
            const rgb = { r: (key >> 16) & 255, g: (key >> 8) & 255, b: key & 255 };
            return { key, population, distance: Math.hypot(rgb.r - target.r, rgb.g - target.g, rgb.b - target.b) };
          });
          const closePixels = sampledPixels.filter(pixel => pixel.distance <= 42);
          const exact = (closePixels.length ? closePixels : sampledPixels)
            .sort((a, b) => b.population - a.population || a.distance - b.distance)[0];
          if (exact) return `#${exact.key.toString(16).padStart(6, '0')}`;
          return foreground.color.hex();
        }
      } catch (error) {
        console.debug('[ColorThief] Could not identify text ink in this crop; using pixel sampling.', error);
      }
    }

    const pixels = context.getImageData(left, top, right - left, bottom - top).data;
    const colorCounts = new Map<number, number>();
    for (let index = 0; index < pixels.length; index += 4) {
      const red = pixels[index], green = pixels[index + 1], blue = pixels[index + 2];
      if (pixels[index + 3] < 128 || (red > 244 && green > 244 && blue > 244)) continue;
      if ((red * 0.299 + green * 0.587 + blue * 0.114) > 232) continue;
      const r = Math.round(red / 16), g = Math.round(green / 16), b = Math.round(blue / 16);
      const key = (r << 8) | (g << 4) | b;
      colorCounts.set(key, (colorCounts.get(key) ?? 0) + 1);
    }
    let mostCommon = 0, count = 0;
    for (const [key, amount] of colorCounts) {
      if (amount > count) { mostCommon = key; count = amount; }
    }
    if (!count) return '#111111';
    const hex = (value: number) => Math.min(255, value * 16).toString(16).padStart(2, '0');
    return `#${hex((mostCommon >> 8) & 15)}${hex((mostCommon >> 4) & 15)}${hex(mostCommon & 15)}`;
  }

  private isPredominantlyWhitePage(source: HTMLCanvasElement): boolean {
    if (!source.width || !source.height) return false;
    const sample = window.document.createElement('canvas');
    sample.width = 64;
    sample.height = 64;
    const context = sample.getContext('2d', { willReadFrequently: true });
    if (!context) return false;
    context.drawImage(source, 0, 0, sample.width, sample.height);
    const pixels = context.getImageData(0, 0, sample.width, sample.height).data;
    let whitePixels = 0;
    const total = pixels.length / 4;
    for (let index = 0; index < pixels.length; index += 4) {
      const red = pixels[index], green = pixels[index + 1], blue = pixels[index + 2];
      if (Math.min(red, green, blue) >= 240 && Math.max(red, green, blue) - Math.min(red, green, blue) <= 18) whitePixels++;
    }
    return whitePixels / total >= 0.94;
  }

  private sampleRenderedBackgroundColor(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    width: number,
    height: number,
    scale: number,
  ): string {
    const canvas = context.canvas;
    // Stay close to this text run. A wide ring picks up neighbouring text,
    // borders, and graphics and can paint their color behind the edited text.
    const pad = Math.max(1, Math.round(scale));
    const left = Math.max(0, Math.floor(x * scale));
    const top = Math.max(0, Math.floor(y * scale));
    const right = Math.min(canvas.width, Math.ceil((x + width) * scale));
    const bottom = Math.min(canvas.height, Math.ceil((y + height) * scale));
    const outerLeft = Math.max(0, left - pad), outerTop = Math.max(0, top - pad);
    const outerRight = Math.min(canvas.width, right + pad), outerBottom = Math.min(canvas.height, bottom + pad);
    const pixels = context.getImageData(outerLeft, outerTop, outerRight - outerLeft, outerBottom - outerTop);
    const ring = window.document.createElement('canvas');
    ring.width = pixels.width;
    ring.height = pixels.height;
    const ringContext = ring.getContext('2d', { willReadFrequently: true });
    let dominantRgb: { r: number; g: number; b: number } | undefined;
    if (ringContext) {
      const ringPixels = ringContext.createImageData(pixels.width, pixels.height);
      ringPixels.data.set(pixels.data);
      for (let py = outerTop; py < outerBottom; py++) {
        for (let px = outerLeft; px < outerRight; px++) {
          const offset = ((py - outerTop) * pixels.width + (px - outerLeft)) * 4;
          const isTopOrBottomBand = py < top || py >= bottom;
          const isDirectlyAboveOrBelowRun = px >= left && px < right;
          if (!isTopOrBottomBand || !isDirectlyAboveOrBelowRun) ringPixels.data[offset + 3] = 0;
        }
      }
      ringContext.putImageData(ringPixels, 0, 0);
      try {
        const dominantBackground = getColorSync(ring, {
          quality: 1,
          ignoreWhite: false,
          alphaThreshold: 128,
          colorSpace: 'rgb',
        });
        if (dominantBackground) dominantRgb = dominantBackground.rgb();
      } catch (error) {
        console.debug('[ColorThief] Could not identify background in this crop; using median sampling.', error);
      }
    }
    const channels: [number[], number[], number[]] = [[], [], []];
    const exactColors = new Map<number, number>();
    for (let py = outerTop; py < outerBottom; py++) {
      for (let px = outerLeft; px < outerRight; px++) {
        // Ignore the side edges: they are where adjacent letters and nearby
        // rules most often contaminate a background estimate.
        if (!(px >= left && px < right) || !(py < top || py >= bottom)) continue;
        const offset = ((py - outerTop) * pixels.width + px - outerLeft) * 4;
        if (pixels.data[offset + 3] < 128) continue;
        const red = pixels.data[offset], green = pixels.data[offset + 1], blue = pixels.data[offset + 2];
        channels[0].push(red); channels[1].push(green); channels[2].push(blue);
        const key = (red << 16) | (green << 8) | blue;
        exactColors.set(key, (exactColors.get(key) ?? 0) + 1);
      }
    }
    if (!channels[0].length) return '#ffffff';
    if (exactColors.size) {
      const candidates = [...exactColors.entries()].map(([key, population]) => {
        const rgb = { r: (key >> 16) & 255, g: (key >> 8) & 255, b: key & 255 };
        const distance = dominantRgb
          ? Math.hypot(rgb.r - dominantRgb.r, rgb.g - dominantRgb.g, rgb.b - dominantRgb.b)
          : 0;
        return { key, population, distance };
      });
      const nearDominant = dominantRgb ? candidates.filter(candidate => candidate.distance <= 28) : candidates;
      const selected = (nearDominant.length ? nearDominant : candidates)
        .sort((a, b) => b.population - a.population || a.distance - b.distance)[0];
      if (selected) return `#${selected.key.toString(16).padStart(6, '0')}`;
    }
    const median = (values: number[]) => {
      values.sort((a, b) => a - b);
      return values[Math.floor(values.length / 2)];
    };
    return `#${channels.map(values => median(values).toString(16).padStart(2, '0')).join('')}`;
  }

  private colorHexToRgb(hex: string): { r: number; g: number; b: number } {
    const value = hex.replace('#', '').trim();
    const expanded = value.length === 3 ? value.split('').map(channel => channel + channel).join('') : value;
    const parsed = Number.parseInt(expanded.slice(0, 6), 16);
    return Number.isFinite(parsed)
      ? { r: (parsed >> 16) & 255, g: (parsed >> 8) & 255, b: parsed & 255 }
      : { r: 255, g: 255, b: 255 };
  }

  private getPdfJsRuntime(): Promise<typeof pdfjsLib> {
    if (!this.pdfRuntimePromise) {
      this.pdfRuntimePromise = (async () => {
        // This editor runs exclusively on the user-provided public/old build.
        const moduleUrl = new URL('/old/pdf.min.js', window.location.href).href;
        const runtime = await import(moduleUrl) as typeof pdfjsLib;
        (runtime.GlobalWorkerOptions as { workerSrc: string }).workerSrc = '/old/pdf.worker.min.js';
        this.engineVersion = runtime.version;
        return runtime;
      })();
    }
    return this.pdfRuntimePromise;
  }
}
