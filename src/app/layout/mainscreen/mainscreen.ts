import { CommonModule } from '@angular/common';
import { AfterViewInit, ChangeDetectorRef, Component, ElementRef, EventEmitter, HostListener, Input, NgZone, OnDestroy, Output, ViewChild, ViewChildren, QueryList } from '@angular/core';
import { FormsModule } from '@angular/forms';
import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument, StandardFonts, degrees, rgb, PDFFont } from 'pdf-lib';
import * as fontkit from '@pdf-lib/fontkit';
import { createWorker } from 'tesseract.js';
import { GoogleFontService, GoogleFontItem } from './fonts/font-catalog';
import { PdfFontDictionaryService, PdfFontDefinition } from '../services/pdf-font-dictionary';
import {Textconverter} from '../services/textconverter';
import {
    Document,
    Packer,
    Paragraph,
    TextRun,
    HeadingLevel,
    AlignmentType,
    UnderlineType,
    Table,
    TableCell,
    TableRow,
    TableLayoutType,
    WidthType,
    BorderStyle
} from "docx";

import type {
  OperationGroup,
  MenuCategoryKey,
  OverlayKind,
  PageItem,
  OverlayItem,
  PdfTool,
  ToolOptionValue,
  ToolOptionField,
  ToolOptionModal,
  FileRecord,
  InspectTextItem,
  HtmlTextItem,
  EditorSnapshot,
  PdfTextItemLike,
  PdfTextStyleLike,
  PdfViewportLike,
  PdfAnnotationLike,
  LinkRect
} from '../services/pdf_interface';
import { MuPdfService } from '../services/mupdf/pdf-extract.service';
import { AboutModalComponent } from '../../about/about';
import { PrivacyModalComponent } from '../../privacy/privacy';
import { LocalSummarizerComponent } from '../summarizer/summarizer';
import { LanguagePickerComponent, MenuLabel, MenuTranslationResult } from '../language-picker/language-picker';

interface LocalModelSetupStatus {
  status: string;
  downloadedBytes: number;
  totalBytes: number;
  error: string;
  modelFilename: string;
}

declare global {
  interface Window {
    pdfMasterDesktop?: {
      getLocalModelStatus(): Promise<LocalModelSetupStatus>;
      retryLocalModelSetup(): Promise<boolean>;
    };
  }
}

@Component({
  selector: 'app-pdf-editor',
  imports: [CommonModule, FormsModule, AboutModalComponent, PrivacyModalComponent, LocalSummarizerComponent, LanguagePickerComponent],
  templateUrl: './mainscreen.html',
  styleUrls: ['./mainscreen.css'],
})
export class Mainscreen implements AfterViewInit, OnDestroy {

  @Input() toolboxOnly = false;
  @Input() externalLanguagePicker = false;
  @Input() layeredCanUndo = false;
  @Input() layeredCanRedo = false;
  @Input() beforeToolAction?: () => Promise<{ bytes?: Uint8Array; pageNumber: number; selectedPageNumbers: number[] } | undefined>;
  @Output() layeredDocumentChanged = new EventEmitter<{ bytes: Uint8Array; fileName: string; pageNumber: number; selectedPageNumbers: number[] }>();
  @Output() layeredVisualToolRequested = new EventEmitter<string>();
  @Output() layeredImageExportRequested = new EventEmitter<{
    action: 'downloadPng' | 'downloadJpeg' | 'downloadSelectedImagesZip' | 'downloadAllImagesZip';
    type: 'image/png' | 'image/jpeg'; scale: number; quality: number; pageNumber: number; selectedPages: number[];
  }>();
  @Output() layeredTaskStateChanged = new EventEmitter<string>();
  @Output() layeredBookletRequested = new EventEmitter<void>();
  @Output() layeredExportRequested = new EventEmitter<'optimize' | 'letterFit' | 'exportHtml' | 'visualRebuild'>();
  @Output() layeredDuplicateRequested = new EventEmitter<void>();
  @Output() layeredRotateRequested = new EventEmitter<number>();
  @Output() layeredHistoryRequested = new EventEmitter<'undo' | 'redo'>();

  @ViewChild('aboutModal') aboutModal!: AboutModalComponent;
@ViewChild('privacyModal') privacyModal!: PrivacyModalComponent;
@ViewChild('localSummarizer') localSummarizer!: LocalSummarizerComponent;
  uiLanguage = 'English';
  menuTranslations: Record<string, string> = {};
  menuLabels: MenuLabel[] = [];
  readonly isDesktopApp = typeof window !== 'undefined' && (!!window.pdfMasterDesktop || location.protocol === 'app:');
  localModelStatus: LocalModelSetupStatus = {
    status: 'checking', downloadedBytes: 0, totalBytes: 0, error: '', modelFilename: '',
  };
  private localModelStatusTimer?: number;
  private localModelStatusRequestActive = false;

openPrivacy() {
  this.privacyModal.open();
}
  openAbout() {
   
    this.aboutModal.open();
  }

  async openLocalSummarizer(): Promise<void> {
    if (!this.currentBytes.length || this.busy) return;
    this.busy = true;
    this.busyLabel = 'Extracting PDF text';
    try {
      const pdf = await this.openPdfJsDocument();
      const pages: { pageNumber: number; text: string; selected: boolean }[] = [];
      for (let index = 0; index < this.pages.length; index++) {
        const pageItem = this.pages[index];
        let text = '';
        if (!pageItem.blank && pageItem.sourceIndex >= 0 && pageItem.sourceIndex < pdf.numPages) {
          const page = await pdf.getPage(pageItem.sourceIndex + 1);
          const content = await page.getTextContent();
          text = (content.items as unknown[])
            .map((item) => this.textConverter.isPdfTextItem(item) ? item.str : '')
            .filter(Boolean)
            .join(' ');
        }
        pages.push({ pageNumber: index + 1, text, selected: pageItem.selected });
      }
      this.localSummarizer.pages = pages;
      this.localSummarizer.documentName = this.fileName;
      this.localSummarizer.open();
    } catch (error) {
      this.status = error instanceof Error ? error.message : 'Could not read text from this PDF.';
    } finally {
      this.busy = false;
      this.busyLabel = '';
    }
  }

  async openToolSummarizer(): Promise<void> {
    if (this.toolboxOnly && this.beforeToolAction) {
      const layeredContext = await this.beforeToolAction();
      if (layeredContext?.bytes?.length) await this.loadBytes(layeredContext.bytes, this.fileName || 'layered-edit.pdf');
      if (layeredContext) {
        this.activateLayeredPage(layeredContext.pageNumber);
        const selected = new Set(layeredContext.selectedPageNumbers);
        this.pages.forEach((page, index) => page.selected = selected.has(index + 1));
      }
    }
    await this.openLocalSummarizer();
  }
  private readonly fontFamilyAliases = {
    helvetica: ['helvetica', 'arial', 'sans-serif', 'sans serif'],
    times: ['times', 'times new roman', 'georgia', 'serif'],
    courier: ['courier', 'courier new', 'mono', 'monospace'],
  } as const;

  constructor(private ngZone: NgZone, 
    private changeDetector: ChangeDetectorRef, 
    private fontService: GoogleFontService,  
     private pdfFontDictionary: PdfFontDictionaryService,
      private textConverter: Textconverter,
       private mupdfService: MuPdfService
    ) {
try {
  this.uiLanguage = localStorage.getItem('pdf-master-studio-language') || 'English';
  this.menuTranslations = JSON.parse(localStorage.getItem('pdf-master-studio-menu-translations') || '{}') as Record<string, string>;
} catch {
  this.uiLanguage = 'English';
  this.menuTranslations = {};
}
this.menuLabels = [
  { id: 'ui-toolbox', label: 'YOUR TOOLBOX' },
  { id: 'ui-pdf-tools', label: 'PDF Tools' },
  { id: 'ui-category-hint', label: 'Choose a category to get started' },
  { id: 'ui-search-function', label: 'Search function' },
  { id: 'ui-no-function', label: 'No function found.' },
  { id: 'ui-tools-count', label: 'tools' },
  { id: 'ui-more-title', label: 'Optimize, protect & analyze' },
  { id: 'ui-home-workspace', label: 'YOUR PDF WORKSPACE' },
  { id: 'ui-home-title', label: 'Everything you need to work with PDFs' },
  { id: 'ui-home-description', label: 'Organize pages, make precise edits, convert files, and protect documents from one place.' },
  { id: 'ui-home-open', label: 'Open a PDF' },
  { id: 'ui-home-note', label: 'Your document is processed in your browser.' },
  { id: 'ui-home-summary-kicker', label: 'AI PDF SUMMARY' },
  { id: 'ui-home-summary-title', label: 'Turn a PDF into a clear summary' },
  { id: 'ui-home-summary-description', label: 'Summarize the whole document or selected pages after opening a PDF.' },
  { id: 'ui-home-chrome', label: 'Chrome Summarizer' },
  { id: 'ui-home-chrome-description', label: 'On-device in supported Chrome' },
  { id: 'ui-home-local', label: 'Local model' },
  { id: 'ui-home-local-description', label: 'In the installed desktop app' },
  { id: 'ui-home-explore', label: 'EXPLORE THE TOOLKIT' },
  { id: 'ui-home-what', label: 'What you can do' },
  { id: 'ui-home-explore-description', label: 'Choose a PDF to get started, then find each tool in the editor menus.' },
  ...this.toolGroups.map((group) => ({ id: `group-${group.key}`, label: group.title })),
  ...this.tools.map((tool, index) => ({ id: `tool-${index}`, label: tool.name })),
];
this.fontService.loadFontsFromAssets().subscribe({
    next: (fonts) => {
      this.setFontChoices(fonts);
    },
    error: (err) => {
      console.error('Failed to pre-fetch fonts-metadata.json', err);
      this.setFontChoices([]);
    }
  });
  }

  // ─── ADD THESE NEW TOOLBAR TRACKING STATE FIELDS HERE ───
  isBoldActive: boolean = false;
  isItalicActive: boolean = false;
  activeFontFamily: string = 'Times New Roman';
  activeBackgroundColor: string = '#ffffff';
  activeTextColor: string = '#111111';
  @ViewChild('mainCanvas') mainCanvas?: ElementRef<HTMLCanvasElement>;
  @ViewChild('nativeTextLayer') nativeTextLayer?: ElementRef<HTMLDivElement>;
  @ViewChildren('thumbCanvas') thumbCanvases!: QueryList<ElementRef<HTMLCanvasElement>>;
// Look near line 30-40 inside your mainscreen.ts class variables:
public isMobileDevice = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  pages: PageItem[] = [];
  overlays: OverlayItem[] = [];
  extraFiles: FileRecord[] = [];
  activePageId = '';
  status = 'Open a PDF to begin.';
  fileName = 'document.pdf';
  currentBytes: Uint8Array<ArrayBufferLike> = new Uint8Array();
  private sourcePageCount = 0;
  busy = false;
  busyLabel = '';
  zoom = this.isMobileScreen() ? 1.0 : 2.15
  rangeText = '';
  stampText = 'APPROVED';
  watermarkText = 'Confidential';
  editText = 'New text';
  author = 'TheConvertor';
  title = 'Edited PDF';
  subject = 'PDF processed in browser';
  keywords = 'pdf, convertor, editor';
  openPassword = '';
  pdfPassword = '';
  ownerPassword = '';
  compression = 0.72;
  compressionLevel = 3;
  compressionScale = 1.15;
  jpegQuality = 0.96;
  imageExportScale = 5;
  pageNumberPosition: 'bottom' | 'top' = 'bottom';
  searchTerm = '';
  toolSearchTerm = '';

  activeToolGroup: MenuCategoryKey | undefined;
  selectedOverlayId = '';
  textInspectMode = false;
  inspectedTextItems: InspectTextItem[] = [];
  htmlEditMode = true;
  htmlTextItems: HtmlTextItem[] = [];
  htmlPageBackgrounds: Record<string, string> = {};
  selectedHtmlTextId = '';
  shapeMenuOpen = false;
  toolOptions?: ToolOptionModal;
  toolOptionValues: Record<string, ToolOptionValue> = {};
  undoStack: EditorSnapshot[] = [];
  redoStack: EditorSnapshot[] = [];
  private dragState?: { id: string; startX: number; startY: number; originalX: number; originalY: number };
  private resizeState?: { id: string; startX: number; startY: number; originalWidth: number; originalHeight: number };
  private htmlTextDragState?: { id: string; startX: number; startY: number; originalX: number; originalY: number };
  private htmlTextResizeState?: { id: string; startX: number; startY: number; originalWidth: number; originalHeight: number; originalSize: number };
  private trackingHtmlEditId = '';
  private trackingOverlayEditId = '';
  private lastWheelPageTurn = 0;
  private readonly htmlBackgroundScale =   this.isMobileScreen() ? 1.0 : 2.4;;
  private activeRenderToken = 0;
  // Increments whenever a different source file is selected. Render work from
  // the previous document must never paint into the newly opened document.
  private pdfDocumentEpoch = 0;
  private thumbnailRenderEpoch = 0;
  private docxOcrWorker?: Awaited<ReturnType<typeof createWorker>>;
  private thumbnailRenderTimer: ReturnType<typeof setTimeout> | undefined;
  private thumbnailRenderPending = false;
  private renderTimer: ReturnType<typeof setTimeout> | undefined;
private activeRenderTask?: { cancel: () => void }; 

  readonly toolGroups: { key: MenuCategoryKey; title: string; hint?: string }[] = [
    { key: 'organize', title: 'Organize' },
    { key: 'convert', title: 'Convert' },
    { key: 'edit', title: 'Edit' },
    { key: 'more', title: 'More', hint: 'Optimize' },
  ];

  readonly tools: PdfTool[] = [
    { name: 'Insert blank page', group: 'organize', action: 'insertBlankPage' },
    { name: 'Merge PDFs', group: 'organize', action: 'merge' },
    { name: 'Split selected pages', group: 'organize', action: 'splitSelected' },
    { name: 'Extract range', group: 'organize', action: 'extractRange' },
    { name: 'Delete selected', group: 'organize', action: 'deleteSelected' },
    { name: 'Duplicate selected', group: 'organize', action: 'duplicateSelected' },
    { name: 'Move selected first', group: 'organize', action: 'moveFirst' },
    { name: 'Move selected last', group: 'organize', action: 'moveLast' },
    { name: 'Reverse pages', group: 'organize', action: 'reversePages' },
    { name: 'Sort odd then even', group: 'organize', action: 'oddEven' },
    { name: 'Sort even then odd', group: 'organize', action: 'evenOdd' },
    { name: 'Rotate left', group: 'organize', action: 'rotateLeft' },
    { name: 'Rotate right', group: 'organize', action: 'rotateRight' },
    { name: 'Rotate 180', group: 'organize', action: 'rotate180' },
    { name: 'Select all', group: 'organize', action: 'selectAll' },
    { name: 'Clear selection', group: 'organize', action: 'clearSelection' },
    { name: 'Select odd pages', group: 'organize', action: 'selectOdd' },
    { name: 'Select even pages', group: 'organize', action: 'selectEven' },
    { name: 'Keep selected only', group: 'organize', action: 'keepSelected' },
    { name: 'Remove blank-like pages', group: 'organize', action: 'removeBlank' },
    { name: 'Reset from source', group: 'organize', action: 'reset' },
    { name: 'Export PDF', group: 'convert', action: 'downloadPdf' },
    { name: 'Convert page to PNG', group: 'convert', action: 'downloadPng' },
    { name: 'Convert page to JPEG', group: 'convert', action: 'downloadJpeg' },
    { name: 'PDF to Word (.docx)', group: 'convert', action: 'exportDocx' },
    { name: 'PDF to DOC', group: 'convert', action: 'exportDoc' },
    { name: 'Export to HTML', group: 'convert', action: 'exportHtml' },
    { name: 'PDF to Excel', group: 'convert', action: 'exportExcel' },
    { name: 'PDF to Text', group: 'convert', action: 'exportText' },
    { name: 'Export selected as PDFs', group: 'convert', action: 'downloadSelected' },
    { name: 'Export selected images ZIP', group: 'convert', action: 'downloadSelectedImagesZip' },
    { name: 'Export all images ZIP', group: 'convert', action: 'downloadAllImagesZip' },
    { name: 'Make booklet order', group: 'convert', action: 'booklet' },
    { name: 'A4 fit copy', group: 'convert', action: 'a4Fit' },
    { name: 'US Letter fit copy', group: 'convert', action: 'letterFit' },
    { name: 'Flatten edits', group: 'convert', action: 'downloadFlattened' },
    { name: 'Rebuild visual PDF', group: 'convert', action: 'visualRebuild' },
    { name: 'Generate watermarked PDF', group: 'convert', action: 'watermarkedPdf' },
    { name: 'Generate bookmarks', group: 'convert', action: 'generateBookmarks' },
    { name: 'Reconstruct HTML page', group: 'edit', action: 'reconstructHtml' },
    { name: 'Inspect text layer', group: 'edit', action: 'inspectText' },
    { name: 'Add text', group: 'edit', action: 'addText' },
    { name: 'Add image', group: 'edit', action: 'chooseImage' },
    { name: 'Add signature', group: 'edit', action: 'addSignature' },
    { name: 'Add highlight', group: 'edit', action: 'addHighlight' },
    { name: 'Add ellipse', group: 'edit', action: 'addEllipse' },
    { name: 'Add line', group: 'edit', action: 'addLine' },
    { name: 'Add redaction box', group: 'edit', action: 'addRedaction' },
    { name: 'Add rectangle', group: 'edit', action: 'addRectangle' },
    { name: 'Add square', group: 'edit', action: 'addSquare' },
    { name: 'Stamp page', group: 'edit', action: 'stampPage' },
    { name: 'Watermark all', group: 'edit', action: 'watermarkAll' },
    { name: 'Page numbers', group: 'edit', action: 'pageNumbers' },
    { name: 'Clear page edits', group: 'edit', action: 'clearPageEdits' },
    { name: 'Clear all edits', group: 'edit', action: 'clearAllEdits' },
    { name: 'Apply metadata', group: 'edit', action: 'metadata' },
    { name: 'Optimize structure', group: 'optimize', action: 'optimize' },
    { name: 'Compress preview export', group: 'optimize', action: 'compressedPdf' },
    { name: 'Downsample page image', group: 'optimize', action: 'downsampleActive' },
    { name: 'Remove embedded edits', group: 'optimize', action: 'clearAllEdits' },
    { name: 'Fast web save', group: 'optimize', action: 'optimize' },
    { name: 'Sanitize metadata', group: 'protect', action: 'sanitizeMetadata' },
    { name: 'Add password', group: 'protect', action: 'encryptPdf' },
    { name: 'Owner note stamp', group: 'protect', action: 'ownerStamp' },
    { name: 'Redact selected page', group: 'protect', action: 'addRedaction' },
    { name: 'Lock visual copy', group: 'protect', action: 'downloadFlattened' },
    { name: 'Read document info', group: 'analyze', action: 'docInfo' },
    { name: 'Count pages', group: 'analyze', action: 'countPages' },
    { name: 'Find page by text', group: 'analyze', action: 'findText' },
    { name: 'Audit dimensions', group: 'analyze', action: 'auditDimensions' },
    { name: 'List selected pages', group: 'analyze', action: 'listSelected' },
  ];
  

  async ngAfterViewInit(): Promise<void> {
    this.configureMobileRendering();
    const runtime = await this.getPdfJsRuntime();
    (runtime.GlobalWorkerOptions as { workerSrc: string }).workerSrc = this.toolboxOnly ? '/old/pdf.worker.min.js' : '/assets/pdf.worker.mjs';
    this.thumbCanvases.changes.subscribe(() => this.queueThumbRender());
    if (this.isDesktopApp) {
      await this.refreshLocalModelStatus();
      this.startLocalModelStatusPolling();
    }
  }

  ngOnDestroy(): void {
    if (this.localModelStatusTimer !== undefined) window.clearInterval(this.localModelStatusTimer);
  }

  async refreshLocalModelStatus(): Promise<void> {
    if (!this.isDesktopApp || this.localModelStatusRequestActive) return;
    this.localModelStatusRequestActive = true;
    try {
      if (window.pdfMasterDesktop) {
        this.localModelStatus = await window.pdfMasterDesktop.getLocalModelStatus();
      } else {
        const response = await fetch('/_electron/local-model-status');
        if (!response.ok) throw new Error('Could not read local model status.');
        this.localModelStatus = await response.json() as LocalModelSetupStatus;
      }
      if (['ready', 'error', 'unsupported'].includes(this.localModelStatus.status)) {
        if (this.localModelStatusTimer !== undefined) {
          window.clearInterval(this.localModelStatusTimer);
          this.localModelStatusTimer = undefined;
        }
      }
    } catch {
      // The desktop protocol can still be initializing while the home screen starts.
    } finally {
      this.localModelStatusRequestActive = false;
    }
  }

  async retryLocalModelSetup(): Promise<void> {
    if (!this.isDesktopApp) return;
    this.localModelStatus = { ...this.localModelStatus, status: 'checking', error: '' };
    if (window.pdfMasterDesktop) {
      await window.pdfMasterDesktop.retryLocalModelSetup().catch(() => false);
    } else {
      await fetch('/_electron/local-model-retry', { method: 'POST' }).catch(() => undefined);
    }
    this.startLocalModelStatusPolling();
    await this.refreshLocalModelStatus();
  }

  get localModelDownloadPercent(): number {
    const { downloadedBytes, totalBytes } = this.localModelStatus;
    return totalBytes > 0 ? Math.min(100, Math.round(downloadedBytes / totalBytes * 100)) : 0;
  }

  private startLocalModelStatusPolling(): void {
    if (!this.isDesktopApp || this.localModelStatusTimer !== undefined) return;
    this.localModelStatusTimer = window.setInterval(() => void this.refreshLocalModelStatus(), 1000);
  }

  get activePage(): PageItem | undefined {
    return this.pages.find((page) => page.id === this.activePageId) ?? this.pages[0];
  }

  get selectedPages(): PageItem[] {
   
    return this.pages.filter((page) => page.selected);
  }

  get pageOverlays(): OverlayItem[] {
    const id = this.activePage?.id;
    return id ? this.overlays.filter((item) => item.pageId === id) : [];
  }

  get activeHtmlTextItems(): HtmlTextItem[] {

    const id = this.activePage?.id;
    return id ? this.htmlTextItems.filter((item) => item.pageId === id) : [];
  }

  get activeHtmlBackground(): string {
    const id = this.activePage?.id;
    return id ? this.htmlPageBackgrounds[id] ?? '' : '';
  }

  get selectedHtmlText(): HtmlTextItem | undefined {
    
    return this.htmlTextItems.find((item) => item.id === this.selectedHtmlTextId);
  }

  get selectedOverlay(): OverlayItem | undefined {
    return this.overlays.find((item) => item.id === this.selectedOverlayId);
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  shapeFillColor(item: OverlayItem): string | null {
    if (item.kind === 'highlight') return item.fillColor ?? item.color;
    if (item.kind === 'rectangle' || item.kind === 'ellipse') {
      return item.fillEnabled ? item.fillColor ?? item.color : 'transparent';
    }
    return null;
  }

  shapeBorderColor(item: OverlayItem): string | null {
    return item.kind === 'rectangle' || item.kind === 'ellipse'
      ? item.borderColor ?? item.color
      : null;
  }

  shapeBorderWidth(item: OverlayItem): number | null {
    return item.kind === 'rectangle' || item.kind === 'ellipse'
      ? item.borderWidth ?? 2
      : null;
  }

  get visibleTools(): PdfTool[] {
    return this.tools;
  }

  toolsFor(group: OperationGroup): PdfTool[] {
    return this.visibleTools.filter((tool) => tool.group === group && tool.action !== 'reconstructHtml');
  }

  toolsForCategory(group: MenuCategoryKey): PdfTool[] {
    const term = this.toolSearchTerm.trim().toLowerCase();
    const base = term
      ? this.visibleTools
      : group === 'more'
      ? this.visibleTools.filter((tool) => ['optimize', 'protect', 'analyze'].includes(tool.group))
      : this.visibleTools.filter((tool) => tool.group === group);
    return base
      .filter((tool) => tool.action !== 'reconstructHtml')
      .filter((tool) => !term || this.toolLabel(tool).toLowerCase().includes(term) || tool.name.toLowerCase().includes(term) || tool.action.toLowerCase().includes(term));
  }

  get activeMenuTools(): PdfTool[] {
    return this.activeToolGroup ? this.toolsForCategory(this.activeToolGroup) : [];
  }

  activeMenuTitle(): string {
    const group = this.toolGroups.find((item) => item.key === this.activeToolGroup);
    return group ? this.groupLabel(group) : 'Tools';
  }

  groupLabel(group: { key: MenuCategoryKey; title: string }): string {
    return this.menuTranslations[`group-${group.key}`] || group.title;
  }

  uiText(id: string, fallback: string): string {
    return this.menuTranslations[`ui-${id}`] || fallback;
  }

  toolLabel(tool: PdfTool): string {
    const index = this.tools.indexOf(tool);
    return this.menuTranslations[`tool-${index}`] || tool.name;
  }

  applyMenuTranslations(result: MenuTranslationResult): void {
    this.uiLanguage = result.language;
    this.menuTranslations = result.translations;
    try {
      localStorage.setItem('pdf-master-studio-language', result.language);
      localStorage.setItem('pdf-master-studio-menu-translations', JSON.stringify(result.translations));
    } catch {
      // Keep the current session localized when persistent storage is unavailable.
    }
  }

  toggleToolMenu(group: MenuCategoryKey): void {
    this.activeToolGroup = this.activeToolGroup === group ? undefined : group;
    this.toolSearchTerm = '';
  }

  closeToolMenu(): void {
    this.activeToolGroup = undefined;
    this.toolSearchTerm = '';
  }

  async runMenuTool(action: string): Promise<void> {
    this.closeToolMenu();
    await this.run(action);
  }

  iconForGroup(group: MenuCategoryKey): string {
    const icons: Record<MenuCategoryKey, string> = {
      organize: 'fa-table-cells-large',
      convert: 'fa-right-left',
      edit: 'fa-pen-to-square',
      more: 'fa-ellipsis',
    };
    return icons[group];
  }

  @HostListener('window:resize')
  handleWindowResize(): void {
    this.fitZoomForMobile();
    if (this.currentBytes.length) this.queueActiveRender();
  }

  iconForAction(action: string): string {
    const icons: Record<string, string> = {
      merge: 'fa-object-group',
      splitSelected: 'fa-scissors',
      extractRange: 'fa-filter',
      deleteSelected: 'fa-trash',
      duplicateSelected: 'fa-copy',
      moveFirst: 'fa-angles-up',
      moveLast: 'fa-angles-down',
      reversePages: 'fa-arrow-right-arrow-left',
      oddEven: 'fa-arrow-down-1-9',
      evenOdd: 'fa-arrow-down-9-1',
      rotateLeft: 'fa-rotate-left',
      rotateRight: 'fa-rotate-right',
      rotate180: 'fa-arrows-rotate',
      selectAll: 'fa-check-double',
      clearSelection: 'fa-ban',
      selectOdd: 'fa-list-ol',
      selectEven: 'fa-list',
      keepSelected: 'fa-box-archive',
      removeBlank: 'fa-eraser',
      reset: 'fa-clock-rotate-left',
      downloadPdf: 'fa-floppy-disk',
      downloadPng: 'fa-file-image',
      downloadJpeg: 'fa-image',
      exportDocx: 'fa-file-word',
      exportDoc: 'fa-file-word',
      exportHtml: 'fa-file-code',
      exportExcel: 'fa-file-excel',
      exportText: 'fa-file-lines',
      downloadSelected: 'fa-file-export',
      downloadSelectedImagesZip: 'fa-file-zipper',
      downloadAllImagesZip: 'fa-images',
      booklet: 'fa-book-open',
      a4Fit: 'fa-file-lines',
      letterFit: 'fa-file',
      downloadFlattened: 'fa-layer-group',
      visualRebuild: 'fa-wand-magic-sparkles',
      generateBookmarks: 'fa-bookmark',
      inspectText: 'fa-magnifying-glass',
      addText: 'fa-font',
      chooseImage: 'fa-image',
      addSignature: 'fa-signature',
      addHighlight: 'fa-highlighter',
      addEllipse: 'fa-circle',
      addLine: 'fa-minus',
      addRedaction: 'fa-square',
      stampPage: 'fa-stamp',
      watermarkAll: 'fa-droplet',
      watermarkedPdf: 'fa-file-shield',
      pageNumbers: 'fa-hashtag',
      clearPageEdits: 'fa-broom',
      clearAllEdits: 'fa-soap',
      metadata: 'fa-tags',
      optimize: 'fa-gauge-high',
      compressedPdf: 'fa-compress',
      downsampleActive: 'fa-minimize',
      sanitizeMetadata: 'fa-user-shield',
      encryptPdf: 'fa-lock',
      ownerStamp: 'fa-id-badge',
      docInfo: 'fa-circle-info',
      countPages: 'fa-calculator',
      findText: 'fa-search',
      auditDimensions: 'fa-ruler-combined',
      listSelected: 'fa-list-check',
    };
    return icons[action] ?? 'fa-wand-magic-sparkles';
  }

  handleViewerWheel(event: WheelEvent): void {
    
    if (!this.pages.length || Math.abs(event.deltaY) < 16) return;
    const shell = event.currentTarget as HTMLElement;
    const currentIndex = this.pages.findIndex((page) => page.id === this.activePageId);
    if (currentIndex < 0) return;
    const now = Date.now();
    if (now - this.lastWheelPageTurn < 420) return;

    const atBottom = shell.scrollTop + shell.clientHeight >= shell.scrollHeight - 6;
    const atTop = shell.scrollTop <= 6;
    if (event.deltaY > 0 && atBottom && currentIndex < this.pages.length - 1) {
      event.preventDefault();
      this.lastWheelPageTurn = now;
      this.setActive(this.pages[currentIndex + 1]);
      setTimeout(() => shell.scrollTop = 0);
    } else if (event.deltaY < 0 && atTop && currentIndex > 0) {
      event.preventDefault();
      this.lastWheelPageTurn = now;
      this.setActive(this.pages[currentIndex - 1]);
      setTimeout(() => shell.scrollTop = shell.scrollHeight);
    }
  }

  async loadMainFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    await this.loadBytes(new Uint8Array(await file.arrayBuffer()), file.name);
    input.value = '';
   
  }

  async addMergeFiles(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    if (!files.length) return;

    if (!this.toolboxOnly) this.recordHistory();
    this.extraFiles = [];
    for (const file of files) {
      this.extraFiles.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
    }
    this.status = `Merging ${this.extraFiles.length} PDF${this.extraFiles.length === 1 ? '' : 's'} with the open document...`;
    input.value = '';
    if (this.toolboxOnly) await this.run('merge', true);
    else await this.mergePdfs();
  }

  async run(action: string, optionsConfirmed = false): Promise<void> {
    const preserveLayeredTextSource = this.toolboxOnly && ['exportDocx', 'exportHtml', 'exportDoc', 'exportExcel', 'exportText'].includes(action);
    // The layered route already owns editable text, image, and shape layers.
    // Most toolbox actions only download a result or inspect the current file;
    // re-importing their temporary PDF would flatten those layers into pixels.
    const layeredDocumentMutationActions = new Set([
      'insertBlankPage', 'merge', 'deleteSelected', 'duplicateSelected', 'moveFirst', 'moveLast',
      'reversePages', 'oddEven', 'evenOdd', 'rotateLeft', 'rotateRight', 'rotate180',
      'keepSelected', 'removeBlank', 'reset', 'booklet', 'reconstructHtml', 'stampPage',
      'watermarkAll', 'pageNumbers', 'clearPageEdits', 'clearAllEdits',
    ]);
    if (this.toolboxOnly && (action === 'undo' || action === 'redo')) {
      this.layeredHistoryRequested.emit(action);
      return;
    }
    if (this.toolboxOnly && ['addText', 'chooseImage', 'addSignature', 'addWhiteout', 'addRedaction', 'addHighlight', 'addRectangle', 'addSquare', 'addEllipse', 'addLine'].includes(action)) {
      this.layeredVisualToolRequested.emit(action);
      return;
    }
    if (!optionsConfirmed && this.openToolOptions(action)) return;
    if (this.toolboxOnly && ['optimize', 'letterFit', 'exportHtml', 'visualRebuild'].includes(action)) {
      this.layeredExportRequested.emit(action as 'optimize' | 'letterFit' | 'exportHtml' | 'visualRebuild');
      return;
    }
    if (this.toolboxOnly && action === 'duplicateSelected') {
      this.layeredDuplicateRequested.emit();
      return;
    }
    if (this.toolboxOnly && ['rotateLeft', 'rotateRight', 'rotate180'].includes(action)) {
      this.layeredRotateRequested.emit(action === 'rotateLeft' ? -90 : action === 'rotateRight' ? 90 : 180);
      return;
    }
    if (this.toolboxOnly && action === 'booklet') {
      this.layeredBookletRequested.emit();
      return;
    }
    if (this.toolboxOnly && ['downloadPng', 'downloadJpeg', 'downloadSelectedImagesZip', 'downloadAllImagesZip'].includes(action)) {
      const imageAction = action as 'downloadPng' | 'downloadJpeg' | 'downloadSelectedImagesZip' | 'downloadAllImagesZip';
      this.layeredImageExportRequested.emit({
        action: imageAction,
        type: action === 'downloadJpeg' ? 'image/jpeg' : 'image/png',
        scale: this.effectiveImageExportScale(),
        quality: this.effectiveJpegQuality(),
        pageNumber: Math.max(1, this.pages.findIndex(page => page.id === this.activePageId) + 1),
        selectedPages: this.selectedPages.map(page => this.pages.indexOf(page) + 1).filter(page => page > 0),
      });
      return;
    }
    if (this.toolboxOnly) this.layeredTaskStateChanged.emit(this.busyMessageFor(action));
    try {
      let docxSourceBytes: Uint8Array | undefined;
      let htmlSourceBytes: Uint8Array | undefined;
      if (this.toolboxOnly && this.beforeToolAction && (!preserveLayeredTextSource || action === 'exportDocx' || action === 'exportHtml')) {
        const layeredContext = await this.beforeToolAction();
        if (layeredContext?.bytes?.length) {
          if (action === 'exportDocx') docxSourceBytes = new Uint8Array(layeredContext.bytes);
          else if (action === 'exportHtml') htmlSourceBytes = new Uint8Array(layeredContext.bytes);
          else await this.loadBytes(layeredContext.bytes, this.fileName || 'layered-edit.pdf');
        }
        if (layeredContext) {
          this.activateLayeredPage(layeredContext.pageNumber);
          const selected = new Set(layeredContext.selectedPageNumbers);
          this.pages.forEach((page, index) => page.selected = selected.has(index + 1));
        }
      }
      if (this.shouldRecordHistory(action)) this.recordHistory();
      this.busy = true;
      this.busyLabel = this.busyMessageFor(action);
      switch (action) {
        case 'undo': this.undo(); break;
        case 'redo': this.redo(); break;
        case 'insertBlankPage': this.insertBlankPageBeforeActive(); break;
        case 'addRectangle': this.addShape('rectangle'); break;
        case 'addSquare': this.addShape('square'); break;
        case 'addWhiteout': this.addWhiteout(); break;
        case 'merge': await this.mergePdfs(); break;
        case 'splitSelected': await this.downloadSelectedAsOne(); break;
        case 'extractRange': await this.extractRange(); break;
        case 'deleteSelected': this.deleteSelectedPages(); break;
        case 'duplicateSelected': this.duplicateSelected(); break;
        case 'moveFirst': this.moveSelected(true); break;
        case 'moveLast': this.moveSelected(false); break;
        case 'reversePages': this.pages.reverse(); this.afterPageChange('Page order reversed.'); break;
        case 'oddEven': this.sortByParity(true); break;
        case 'evenOdd': this.sortByParity(false); break;
        case 'rotateLeft': this.rotateSelected(-90); break;
        case 'rotateRight': this.rotateSelected(90); break;
        case 'rotate180': this.rotateSelected(180); break;
        case 'selectAll': this.pages.forEach((page) => page.selected = true); this.status = 'All pages selected.'; break;
        case 'clearSelection': this.pages.forEach((page) => page.selected = false); this.status = 'Selection cleared.'; break;
        case 'selectOdd': this.selectParity(true); break;
        case 'selectEven': this.selectParity(false); break;
        case 'keepSelected': this.keepSelected(); break;
        case 'removeBlank': this.removeBlankLikePages(); break;
        case 'reset': await this.loadBytes(this.currentBytes, this.fileName); break;
        case 'downloadPdf': await this.downloadPdf(true, 'edited.pdf'); break;
        case 'downloadPng': await this.downloadActiveImage('image/png', 'page.png'); break;
        case 'downloadJpeg': await this.downloadActiveImage('image/jpeg', 'page.jpg', this.jpegQuality); break;
        case 'exportDocx': await this.exportDocx(docxSourceBytes); break;
        case 'exportDoc': await this.exportDoc(); break;
        case 'exportHtml': await this.exportHtml(htmlSourceBytes); break;
        case 'exportExcel': await this.exportExcel(); break;
        case 'exportText': await this.exportText(); break;
        case 'downloadSelected': await this.downloadSelectedSeparately(); break;
        case 'downloadSelectedImagesZip': await this.downloadImagesZip(this.selectedPages, 'selected-page-images.zip'); break;
        case 'downloadAllImagesZip': await this.downloadImagesZip(this.pages, 'all-page-images.zip'); break;
        case 'booklet': await this.bookletOrder(); break;
        case 'a4Fit': await this.downloadFittedPdf(595.28, 841.89, 'a4-fit.pdf'); break;
        case 'letterFit': await this.downloadFittedPdf(612, 792, 'letter-fit.pdf'); break;
        case 'downloadFlattened': await this.downloadPdf(true, 'flattened.pdf'); break;
        case 'visualRebuild': await this.downloadVisualRebuildPdf(); break;
        case 'generateBookmarks': await this.generateBookmarks(); break;
        case 'watermarkedPdf': await this.downloadWatermarkedPdf(); break;
        case 'reconstructHtml': await this.reconstructAllHtmlFromCurrentPdf(); break;
        case 'inspectText': await this.inspectTextLayer(); break;
        case 'addText': this.addOverlay('text'); break;
        case 'chooseImage': document.getElementById('imageUpload')?.click(); break;
        case 'addSignature': this.addOverlay('signature'); break;
        case 'addHighlight': this.addOverlay('highlight'); break;
        case 'addEllipse': this.addOverlay('ellipse'); break;
        case 'addLine': this.addOverlay('line'); break;
        case 'addRedaction': this.addWhiteout(); break;
        case 'stampPage': this.stampPage(); break;
        case 'watermarkAll': this.watermarkAll(); break;
        case 'pageNumbers': this.pageNumbers(); break;
        case 'clearPageEdits': this.clearPageEdits(); break;
        case 'clearAllEdits': this.overlays = []; this.status = 'All edit overlays cleared.'; break;
        case 'metadata': await this.downloadPdf(true, 'metadata-applied.pdf', true); break;
        case 'optimize': await this.downloadPdf(true, 'optimized.pdf', true); break;
        case 'compressedPdf': await this.downloadRasterPdf('compressed-preview.pdf'); break;
        case 'downsampleActive': await this.downloadActiveImage('image/jpeg', 'downsampled-page.jpg', this.compression); break;
        case 'sanitizeMetadata': await this.sanitizeMetadata(); break;
        case 'encryptPdf': await this.downloadEncryptedPdf(); break;
        case 'ownerStamp': this.stampPage(this.stampText || 'Owner copy'); break;
        case 'docInfo': await this.docInfo(); break;
        case 'countPages': this.status = `${this.pages.length} page(s) in current document.`; break;
        case 'findText': await this.findText(); break;
        case 'auditDimensions': this.auditDimensions(); break;
        case 'listSelected': this.status = this.selectedPages.length ? `Selected: ${this.selectedPages.map((p) => this.pages.indexOf(p) + 1).join(', ')}` : 'No pages selected.'; break;
      }
    } catch (error) {
      this.status = error instanceof Error ? error.message : 'Operation failed.';
    } finally {
      if (this.toolboxOnly) this.layeredTaskStateChanged.emit('');
      if (this.toolboxOnly && this.currentBytes.length && layeredDocumentMutationActions.has(action)) {
        try { await this.emitLayeredDocument(); }
        catch (error) { this.status = error instanceof Error ? error.message : 'Could not refresh the layered view.'; }
      }
      this.busy = false;
      this.busyLabel = '';
    }
  }

  async loadFromLayeredEditor(bytes: Uint8Array, fileName: string): Promise<void> {
    await this.loadBytes(new Uint8Array(bytes), fileName);
  }

  async applyHistoryFromLayeredRoute(action: string): Promise<void> {
    if (action === 'undo') this.undo();
    else if (action === 'redo') this.redo();
    else return;
    if (this.currentBytes.length) await this.emitLayeredDocument();
  }

  getLayeredTextMetadata(pageNumber: number): Array<{
    x: number; y: number; width: number; height: number; text: string;
    fontFamily: string; fontWeight: string; fontStyle: string;
  }> {
    const page = this.pages[pageNumber - 1];
    if (!page) return [];
    return this.htmlTextItems
      .filter(item => item.pageId === page.id)
      .map(item => ({
        x: item.x, y: item.y, width: item.width, height: item.height,
        text: item.text, fontFamily: item.exactFont || item.fontFamily || '',
        fontWeight: item.fontWeight || item.originalFontWeight || 'normal',
        fontStyle: item.fontStyle || item.originalFontStyle || 'normal',
      }));
  }

  activateLayeredPage(pageNumber: number): void {
    const page = this.pages[Math.min(this.pages.length - 1, Math.max(0, pageNumber - 1))];
    if (page && page.id !== this.activePageId) this.setActive(page);
  }

  private async emitLayeredDocument(): Promise<void> {
    const edited = await this.createExportPdf(true);
    const saved = await edited.save();
    const bytes = new Uint8Array(saved.length);
    bytes.set(saved);
    this.layeredDocumentChanged.emit({
      bytes,
      fileName: this.fileName || 'layered-edit.pdf',
      pageNumber: Math.max(1, this.pages.findIndex(page => page.id === this.activePageId) + 1),
      selectedPageNumbers: this.pages.flatMap((page, index) => page.selected ? [index + 1] : []),
    });
  }

  closeToolOptions(): void {
    this.toolOptions = undefined;
    this.toolOptionValues = {};
  }

  async confirmToolOptions(): Promise<void> {
    const action = this.toolOptions?.action;
    if (!action) return;
    this.applyToolOptionValues();
    this.closeToolOptions();
    await this.run(action, true);
  }

  toolActionLabel(action: string): string {
    if (/^add|stampPage|ownerStamp|pageNumbers/i.test(action)) return 'Insert';
    if (/findText/i.test(action)) return 'Search';
    return 'Generate';
  }

  private openToolOptions(action: string): boolean {
    const fields = this.optionFieldsFor(action);
    if (!fields.length) return false;
    this.toolOptions = {
      action,
      title: this.tools.find((tool) => tool.action === action)?.name ?? 'Options',
      fields,
    };
    this.toolOptionValues = Object.fromEntries(fields.map((field) => [field.key, this.valueForOption(field.key)]));
    return true;
  }

  private optionFieldsFor(action: string): ToolOptionField[] {
    const quality: ToolOptionField = { key: 'jpegQuality', label: 'JPEG quality', type: 'range', min: 0.35, max: 1, step: 0.01 };
    const imageScale: ToolOptionField = { key: 'imageExportScale', label: 'Export resolution', type: 'range', min: 2, max: 7, step: 0.25 };
    const compression: ToolOptionField = { key: 'compression', label: 'Compression', type: 'range', min: 0.25, max: 0.95, step: 0.01 };
    const openPassword: ToolOptionField = { key: 'openPassword', label: 'Open password', type: 'password', placeholder: 'Only for locked source PDFs', wide: true };
    const compressionLevel: ToolOptionField = {
      key: 'compressionLevel',
      label: 'Compress level',
      type: 'select',
      options: [
        { label: '1 - light', value: 1 },
        { label: '2', value: 2 },
        { label: '3 - balanced', value: 3 },
        { label: '4', value: 4 },
        { label: '5 - smallest', value: 5 },
      ],
    };
    const rasterScale: ToolOptionField = { key: 'compressionScale', label: 'Raster scale', type: 'range', min: 0.55, max: 2, step: 0.05 };

    switch (action) {
      case 'extractRange':
        return [{ key: 'rangeText', label: 'Range', type: 'text', placeholder: '1-3, 8, 10', wide: true }];
      case 'findText':
        return [{ key: 'searchTerm', label: 'Find text', type: 'text', placeholder: 'Word or phrase', wide: true }];
      case 'addText':
        return [{ key: 'editText', label: 'Edit text', type: 'textarea', placeholder: 'Text to place on the page', wide: true }];
      case 'stampPage':
      case 'ownerStamp':
        return [{ key: 'stampText', label: 'Stamp', type: 'text', placeholder: action === 'ownerStamp' ? 'Owner copy' : 'APPROVED', wide: true }];
      case 'watermarkAll':
      case 'watermarkedPdf':
        return [{ key: 'watermarkText', label: 'Watermark', type: 'text', placeholder: 'Confidential', wide: true }];
      case 'downloadJpeg':
        return [quality, imageScale];
      case 'downloadPng':
      case 'downloadSelectedImagesZip':
      case 'downloadAllImagesZip':
        return [imageScale];
      case 'visualRebuild':
        return [quality];
      case 'compressedPdf':
        return [openPassword, compression, compressionLevel, rasterScale];
      case 'downsampleActive':
        return [compression];
      case 'pageNumbers':
        return [{
          key: 'pageNumberPosition',
          label: 'Numbering',
          type: 'select',
          options: [
            { label: 'Bottom', value: 'bottom' },
            { label: 'Top', value: 'top' },
          ],
        }];
      case 'downloadPdf':
      case 'encryptPdf':
        return [
          openPassword,
          { key: 'pdfPassword', label: 'PDF password', type: 'password', placeholder: action === 'downloadPdf' ? 'Optional' : 'Required' },
          { key: 'ownerPassword', label: 'Owner password', type: 'password', placeholder: 'Optional' },
        ];
      case 'metadata':
        return [
          openPassword,
          { key: 'title', label: 'Title', type: 'text', placeholder: 'Title', wide: true },
          { key: 'author', label: 'Author', type: 'text', placeholder: 'Author', wide: true },
          { key: 'subject', label: 'Subject', type: 'text', placeholder: 'Subject', wide: true },
          { key: 'keywords', label: 'Keywords', type: 'textarea', placeholder: 'Comma-separated keywords', wide: true },
        ];
      default:
        return [];
    }
  }

  private valueForOption(key: string): ToolOptionValue {
    const values: Record<string, ToolOptionValue> = {
      rangeText: this.rangeText,
      searchTerm: this.searchTerm,
      editText: this.editText,
      stampText: this.stampText,
      watermarkText: this.watermarkText,
      jpegQuality: this.jpegQuality,
      imageExportScale: this.imageExportScale,
      compression: this.compression,
      compressionLevel: this.compressionLevel,
      compressionScale: this.compressionScale,
      pageNumberPosition: this.pageNumberPosition,
      openPassword: this.openPassword,
      pdfPassword: this.pdfPassword,
      ownerPassword: this.ownerPassword,
      title: this.title,
      author: this.author,
      subject: this.subject,
      keywords: this.keywords,
    };
    return values[key] ?? '';
  }

  private applyToolOptionValues(): void {
    const hasValue = (key: string) => Object.prototype.hasOwnProperty.call(this.toolOptionValues, key);
    const stringValue = (key: string) => String(this.toolOptionValues[key] ?? '');
    const numberValue = (key: string) => Number(this.toolOptionValues[key]);
    if (hasValue('rangeText')) this.rangeText = stringValue('rangeText');
    if (hasValue('searchTerm')) this.searchTerm = stringValue('searchTerm');
    if (hasValue('editText')) this.editText = stringValue('editText');
    if (hasValue('stampText')) this.stampText = stringValue('stampText') || this.stampText;
    if (hasValue('watermarkText')) this.watermarkText = stringValue('watermarkText') || this.watermarkText;
    if (hasValue('openPassword')) this.openPassword = stringValue('openPassword');
    if (hasValue('pdfPassword')) this.pdfPassword = stringValue('pdfPassword');
    if (hasValue('ownerPassword')) this.ownerPassword = stringValue('ownerPassword');
    if (hasValue('title')) this.title = stringValue('title') || this.title;
    if (hasValue('author')) this.author = stringValue('author') || this.author;
    if (hasValue('subject')) this.subject = stringValue('subject') || this.subject;
    if (hasValue('keywords')) this.keywords = stringValue('keywords') || this.keywords;
    if (hasValue('jpegQuality') && Number.isFinite(numberValue('jpegQuality'))) this.jpegQuality = numberValue('jpegQuality');
    if (hasValue('imageExportScale') && Number.isFinite(numberValue('imageExportScale'))) this.imageExportScale = numberValue('imageExportScale');
    if (hasValue('compression') && Number.isFinite(numberValue('compression'))) this.compression = numberValue('compression');
    if (hasValue('compressionLevel') && Number.isFinite(numberValue('compressionLevel'))) this.compressionLevel = numberValue('compressionLevel');
    if (hasValue('compressionScale') && Number.isFinite(numberValue('compressionScale'))) this.compressionScale = numberValue('compressionScale');
    const numbering = stringValue('pageNumberPosition');
    if (hasValue('pageNumberPosition') && (numbering === 'top' || numbering === 'bottom')) this.pageNumberPosition = numbering;
  }

  undo(): void {
    const snapshot = this.undoStack.pop();
    if (!snapshot) return;
    this.redoStack.push(this.createSnapshot());
    this.restoreSnapshot(snapshot);
    this.status = 'Undo applied.';
  }

  redo(): void {
    const snapshot = this.redoStack.pop();
    if (!snapshot) return;
    this.undoStack.push(this.createSnapshot());
    this.restoreSnapshot(snapshot);
    this.status = 'Redo applied.';
  }

setActive(page: PageItem): void {
  this.activePageId = page.id;
  this.selectedOverlayId = '';
  this.selectedHtmlTextId = '';
  this.inspectedTextItems = [];
  this.textInspectMode = false;
  
  if (this.isMobileScreen()) {
    this.htmlPageBackgrounds = {};
    this.releaseCanvasMemory();
  }
  
  this.fitZoomForMobile();
  this.queueActiveRender();
  
  // Use a small delay to allow memory to stabilize on mobile
  if (this.isMobileScreen()) {
    setTimeout(() => {
      void this.ensureActiveHtmlRebuild();
    }, 300); // 300ms is usually sufficient for WebKit to settle
  }
}

  insertBlankPageBeforeActive(): void {
    const active = this.activePage;
    if (!active) throw new Error('Load a PDF first.');
    this.recordHistory();
    const page: PageItem = {
      id: this.createId(),
      sourceIndex: -1,
      rotation: 0,
      selected: false,
      width: active.width,
      height: active.height,
      blank: true,
    };
    page.thumb = this.createBlankThumb(page);
    const index = Math.max(0, this.pages.findIndex((item) => item.id === active.id));
    this.pages = [...this.pages.slice(0, index), page, ...this.pages.slice(index)];
    this.activePageId = page.id;
    this.closeActiveEditing();
    this.status = 'Blank page inserted before the current page.';
    this.refreshView();
    this.queueActiveRender();
    this.queueThumbRender();
  }

  togglePage(page: PageItem, event: Event): void {
    event.stopPropagation();
    this.recordHistory();
    page.selected = !page.selected;
  }

  movePage(index: number, direction: -1 | 1, event: Event): void {
    event.stopPropagation();
    const target = index + direction;
    if (target < 0 || target >= this.pages.length) return;
    this.recordHistory();
    const [page] = this.pages.splice(index, 1);
    this.pages.splice(target, 0, page);
    this.activePageId = page.id;
    this.status = `Moved page ${index + 1} to ${target + 1}.`;
    this.queueActiveRender();
    this.queueThumbRender();
  }

  deletePage(index: number, event: Event): void {
    event.stopPropagation();
    this.recordHistory();
    const [removed] = this.pages.splice(index, 1);
    if (removed) {
      this.overlays = this.overlays.filter((item) => item.pageId !== removed.id);
      this.htmlTextItems = this.htmlTextItems.filter((item) => item.pageId !== removed.id);
      delete this.htmlPageBackgrounds[removed.id];
    }
    this.activePageId = this.pages[Math.min(index, this.pages.length - 1)]?.id ?? '';
    this.afterPageChange(`Deleted page ${index + 1}.`);
  }

  removeOverlay(item: OverlayItem, event?: Event): void {
    event?.stopPropagation();
    this.overlays = this.overlays.filter((overlay) => overlay.id !== item.id);
    if (this.selectedOverlayId === item.id) this.selectedOverlayId = '';
  }

  selectOverlay(item: OverlayItem, event?: Event): void {
    event?.stopPropagation();
    if (item.locked) return;
    this.selectedOverlayId = item.id;
    this.selectedHtmlTextId = '';
    this.trackingOverlayEditId = '';
    this.trackingHtmlEditId = '';
  }

  closeActiveEditing(): void {
    if (this.textInspectMode) return;
    this.selectedOverlayId = '';
    this.selectedHtmlTextId = '';
    this.trackingOverlayEditId = '';
    this.trackingHtmlEditId = '';
    this.clearInspectLayer();
    this.status = 'Editing applied on the page. Save or flatten to export changes.';
  }

  private clearInspectLayer(): void {
    this.textInspectMode = false;
    this.inspectedTextItems = [];
    this.nativeTextLayer?.nativeElement.replaceChildren();
  }

  selectAllOverlayText(): void {
    const field = document.querySelector('.precision-panel textarea, .precision-panel input') as HTMLInputElement | HTMLTextAreaElement | null;
    field?.focus();
    field?.select();
  }

  duplicateSelectedOverlay(): void {
    const item = this.selectedOverlay;
    if (!item || item.locked) return;
    this.recordHistory();
    const clone: OverlayItem = { ...item, id: this.createId(), x: item.x + 14, y: item.y + 14 };
    this.overlays = [...this.overlays, clone];
    this.selectedOverlayId = clone.id;
    this.status = 'Selected edit duplicated.';
  }

  rotateSelectedOverlay(amount: number): void {
    const item = this.selectedOverlay;
    if (!item || item.locked) return;
    this.recordHistory();
    item.rotation = ((item.rotation ?? 0) + amount + 360) % 360;
  }

  removeSelectedOverlay(): void {
    const item = this.selectedOverlay;
    if (!item || item.locked) return;
    this.recordHistory();
    this.removeOverlay(item);
    this.status = item.generatedFromText ? 'Replacement removed. Original covered text stays hidden.' : 'Selected edit removed.';
  }

  revealOriginalForSelectedOverlay(): void {
    const item = this.selectedOverlay;
    if (!item || !item.generatedFromText) return;
    this.recordHistory();
    this.overlays = this.overlays.filter((overlay) => overlay.id !== item.id && !(overlay.locked && overlay.pageId === item.pageId && Math.abs(overlay.x - item.x) < 2 && Math.abs(overlay.y - item.y) < 2));
    this.selectedOverlayId = '';
    this.status = 'Replacement and its whiteout removed. Original text is visible again.';
  }

  toggleSelectedBold(): void {
    const item = this.selectedOverlay;
    if (!item || item.locked) return;
    this.recordHistory();
    item.fontWeight = Number(item.fontWeight) >= 600 || item.fontWeight === 'bold' ? '400' : '700';
  }

  toggleSelectedItalic(): void {
    const item = this.selectedOverlay;
    if (!item || item.locked) return;
    this.recordHistory();
    item.fontStyle = item.fontStyle === 'italic' ? 'normal' : 'italic';
  }

  setSelectedOverlayAlignment(alignment: 'left' | 'center' | 'right'): void {
    const item = this.selectedOverlay;
    if (!item || item.locked || item.textAlign === alignment) return;
    this.recordHistory();
    item.textAlign = alignment;
    this.changeDetector.markForCheck();
  }

  resizeSelectedText(amount: number): void {
    const item = this.selectedOverlay;
    if (!item || item.locked) return;
    this.recordHistory();
    const nextSize = Math.max(6, Math.min(144, Number(item.size || 18) + amount));
    item.size = nextSize;
    item.height = Math.max(item.height, Math.ceil(nextSize * 1.35));
    this.changeDetector.markForCheck();
  }

  toggleSelectedHtmlBold(): void {
    const item = this.selectedHtmlText;
    if (!item) return;
    this.recordHistory();
    item.fontWeight = Number(item.fontWeight) >= 600 || item.fontWeight === 'bold' ? '400' : '700';
    this.fitHtmlTextBox(item);
  }

  toggleSelectedHtmlItalic(): void {
    const item = this.selectedHtmlText;
    if (!item) return;
    this.recordHistory();
    item.fontStyle = item.fontStyle === 'italic' ? 'normal' : 'italic';
    this.fitHtmlTextBox(item);
  }

  setSelectedHtmlAlignment(alignment: 'left' | 'center' | 'right'): void {
    const item = this.selectedHtmlText;
    if (!item || item.textAlign === alignment) return;
    this.recordHistory();
    item.textAlign = alignment;
    this.changeDetector.markForCheck();
  }

  resizeSelectedHtmlText(amount: number): void {
    const item = this.selectedHtmlText;
    if (!item) return;
    this.recordHistory();
    const nextSize = Math.max(6, Math.min(144, Number(item.size || item.originalSize || 12) + amount));
    item.size = nextSize;
    this.fitHtmlTextBox(item);
    this.changeDetector.markForCheck();
  }

  nudgeSelectedHtmlText(dx: number, dy: number): void {
    const item = this.selectedHtmlText;
    const page = this.activePage;
    if (!item || !page) return;
    this.recordHistory();
    item.x = Math.max(0, Math.min(page.width - item.width, item.x + dx));
    item.y = Math.max(0, Math.min(page.height - item.height, item.y + dy));
  }

htmlToolbarTop(
 item:HtmlTextItem
):number {


 let top =
   item.y * this.zoom
   -
   this.htmlToolbarHeight
   -
   this.toolbarGap;



 // if no space above,
 // show below text

 if(top < 8){


   top =
     (
       item.y
       +
       item.height
     )
     * this.zoom
     +
     this.toolbarGap;

 }


 return top;

}

htmlToolbarLeft(
  item: HtmlTextItem
): number {


  const pageWidth =
    (this.activePage?.width ?? 800)
    * this.zoom;


  let left =
    item.x * this.zoom;



  // center toolbar above text
  left =
    left -
    this.htmlToolbarWidth / 2
    +
    (item.width * this.zoom) / 2;



  // stop left overflow
  if(left < 8){

    left = 8;

  }



  // stop right overflow
  const maxLeft =
    pageWidth
    -
    this.htmlToolbarWidth
    -
    8;



  if(left > maxLeft){

    left = maxLeft;

  }



  return left;

}

  nudgeSelected(dx: number, dy: number): void {
    const item = this.selectedOverlay;
    const page = this.activePage;
    if (!item || !page || item.locked) return;
    this.recordHistory();
    item.x = Math.max(0, Math.min(page.width - item.width, item.x + dx));
    item.y = Math.max(0, Math.min(page.height - item.height, item.y + dy));
  }
private readonly htmlToolbarWidth = 360;
private readonly htmlToolbarHeight = 44;
private readonly toolbarGap = 8;
  toolbarTop(item: OverlayItem): number {
    return Math.max(8, item.y * this.zoom - 58);
  }

  toolbarLeft(item: OverlayItem): number {
    return Math.max(8, item.x * this.zoom);
  }

  async addImageOverlay(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    const page = this.activePage;
    if (!file || !page) return;
    this.recordHistory();
    const dataUrl = await this.readFileAsDataUrl(file);
    const size = await this.getImageSize(dataUrl);
    const maxWidth = page.width * 0.42;
    const scale = Math.min(1, maxWidth / size.width);
    const overlay: OverlayItem = {
      id: this.createId(),
      pageId: page.id,
      kind: 'image',
      text: file.name,
      x: Math.round(page.width * 0.18),
      y: Math.round(page.height * 0.18),
      width: Math.max(80, Math.round(size.width * scale)),
      height: Math.max(60, Math.round(size.height * scale)),
      size: 12,
      color: '#111827',
      opacity: 1,
      imageData: dataUrl,
      imageType: file.type.includes('png') ? 'png' : 'jpg',
      cropX: 0,
      cropY: 0,
      cropWidth: 100,
      cropHeight: 100,
    };
    this.overlays = [...this.overlays, overlay];
    this.selectedOverlayId = overlay.id;
    this.status = 'Image added. Drag it on the page, then save or flatten.';
    input.value = '';
  }

  startDrag(item: OverlayItem, event: PointerEvent): void {
    if ((event.target as HTMLElement).closest('input,button,textarea,.resize-handle')) return;
    if (item.locked) return;
    event.preventDefault();
    this.selectOverlay(item, event);
    this.recordHistory();
    this.dragState = { id: item.id, startX: event.clientX, startY: event.clientY, originalX: item.x, originalY: item.y };
  }

  startResize(item: OverlayItem, event: PointerEvent): void {
    event.stopPropagation();
    event.preventDefault();
    if (item.locked) return;
    this.selectOverlay(item, event);
    this.recordHistory();
    this.resizeState = { id: item.id, startX: event.clientX, startY: event.clientY, originalWidth: item.width, originalHeight: item.height };
  }

  startOverlayMove(item: OverlayItem, event: PointerEvent): void {
    event.stopPropagation();
    event.preventDefault();
    if (item.locked) return;
    this.selectOverlay(item, event);
    this.recordHistory();
    this.dragState = { id: item.id, startX: event.clientX, startY: event.clientY, originalX: item.x, originalY: item.y };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  startHtmlTextDrag(item: HtmlTextItem, event: PointerEvent): void {
    event.stopPropagation();
    event.preventDefault();
    this.selectHtmlText(item, event);
    this.recordHistory();
    this.htmlTextDragState = {
      id: item.id,
      startX: event.clientX,
      startY: event.clientY,
      originalX: item.x,
      originalY: item.y,
    };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  startHtmlTextResize(item: HtmlTextItem, event: PointerEvent): void {
    event.stopPropagation();
    event.preventDefault();
    this.selectHtmlText(item, event);
    this.recordHistory();
    this.htmlTextResizeState = {
      id: item.id,
      startX: event.clientX,
      startY: event.clientY,
      originalWidth: Number(item.width) || 24,
      originalHeight: Number(item.height) || Math.ceil((Number(item.size) || 12) * 1.05),
      originalSize: Math.max(6, Number(item.size) || Number(item.originalSize) || 12),
    };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  resizeHtmlTextFromPointer(event: PointerEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.resizeHtmlTextAt(event.clientX, event.clientY);
  }

  @HostListener('document:mousemove', ['$event'])
  handleHtmlTextResizeMouseMove(event: MouseEvent): void {
    if (this.htmlTextResizeState) this.resizeHtmlTextAt(event.clientX, event.clientY);
  }

  @HostListener('document:mouseup')
  handleHtmlTextResizeMouseUp(): void {
    if (this.htmlTextResizeState) this.stopDrag();
  }

  private resizeHtmlTextAt(clientX: number, clientY: number): void {
    const page = this.activePage;
    const state = this.htmlTextResizeState;
    if (!page || !state) return;

    const item = this.htmlTextItems.find((text) => text.id === state.id);
    if (!item) return;

    const zoom = Math.max(0.01, Number(this.zoom) || 1);
    const x = Number(item.x) || 0;
    const y = Number(item.y) || 0;
    const width = Number(state.originalWidth) + (clientX - state.startX) / zoom;
    const height = Number(state.originalHeight) + (clientY - state.startY) / zoom;
    const nextWidth = Math.max(24, Math.min(Math.round(width), Math.round(page.width - x)));
    const widthScale = nextWidth / state.originalWidth;
    const heightScale = Math.max(1, height) / state.originalHeight;
    const nextSize = Math.max(6, Math.min(144, Math.round(state.originalSize * Math.max(widthScale, heightScale))));
    const nextHeight = Math.max(
      Math.ceil(nextSize * 1.35),
      Math.min(Math.round(height), Math.round(page.height - y)),
    );

    this.htmlTextItems = this.htmlTextItems.map((text) =>
      text.id === item.id ? { ...text, width: nextWidth, height: nextHeight, size: nextSize } : text,
    );
    this.changeDetector.detectChanges();
  }

  @HostListener('window:pointermove', ['$event'])
  handleWindowPointerMove(event: PointerEvent): void {
    if (this.dragState || this.resizeState || this.htmlTextDragState || this.htmlTextResizeState) {
      this.dragOverlay(event);
    }
  }

  @HostListener('window:pointerup')
  @HostListener('window:pointercancel')
  handleWindowPointerEnd(): void {
    this.stopDrag();
  }

  dragOverlay(event: PointerEvent): void {
    const page = this.activePage;
    if (!page) return;
    if (this.htmlTextResizeState) {
      this.resizeHtmlTextFromPointer(event);
      return;
    }
    if (this.htmlTextDragState) {
      const item = this.htmlTextItems.find((text) => text.id === this.htmlTextDragState?.id);
      if (!item) return;
      const x = this.htmlTextDragState.originalX + (event.clientX - this.htmlTextDragState.startX) / this.zoom;
      const y = this.htmlTextDragState.originalY + (event.clientY - this.htmlTextDragState.startY) / this.zoom;
      item.x = Math.max(0, Math.min(Math.round(x), Math.round(page.width - item.width)));
      item.y = Math.max(0, Math.min(Math.round(y), Math.round(page.height - item.height)));
      return;
    }
    if (this.resizeState) {
      const item = this.overlays.find((overlay) => overlay.id === this.resizeState?.id);
      if (!item) return;
      const nextWidth = this.resizeState.originalWidth + (event.clientX - this.resizeState.startX) / this.zoom;
      const nextHeight = this.resizeState.originalHeight + (event.clientY - this.resizeState.startY) / this.zoom;
      item.width = Math.max(16, Math.min(Math.round(nextWidth), Math.round(page.width - item.x)));
      item.height = Math.max(16, Math.min(Math.round(nextHeight), Math.round(page.height - item.y)));
      return;
    }
    if (!this.dragState) return;
    const item = this.overlays.find((overlay) => overlay.id === this.dragState?.id);
    if (!item) return;
    const nextX = this.dragState.originalX + (event.clientX - this.dragState.startX) / this.zoom;
    const nextY = this.dragState.originalY + (event.clientY - this.dragState.startY) / this.zoom;
    item.x = Math.max(0, Math.min(Math.round(nextX), Math.round(page.width - item.width)));
    item.y = Math.max(0, Math.min(Math.round(nextY), Math.round(page.height - item.height)));
  }

  stopDrag(): void {
    this.dragState = undefined;
    this.resizeState = undefined;
    this.htmlTextDragState = undefined;
    this.htmlTextResizeState = undefined;
  }

  htmlTextNeedsSourceMask(item: HtmlTextItem): boolean {
    return item.id === this.selectedHtmlTextId
      || this.htmlTextChanged(item)
      || item.x !== item.originalX
      || item.y !== item.originalY
      || item.width !== item.originalWidth
      || item.height !== item.originalHeight;
  }

  async inspectTextLayer(): Promise<void> {
    const active = this.activePage;
    const host = this.nativeTextLayer?.nativeElement;
    if (!active) throw new Error('Load a PDF first.');
    if (!host) throw new Error('Text layer is not ready.');
    const pdf = await this.openPdfJsDocument();
    const page = await pdf.getPage(active.sourceIndex + 1);
    const viewport = page.getViewport({ scale: 1, rotation: active.rotation });
    const content = await page.getTextContent();
    const items = this.inspectItemsFromTextContent(content, viewport, active.id);
    host.replaceChildren();
    this.inspectedTextItems = items;
    this.textInspectMode = true;
    this.selectedOverlayId = '';
    this.status = `${this.inspectedTextItems.length} text item(s) found. Click a word/fragment to edit it inline.`;
  }

  async reconstructHtmlPage(): Promise<void> {
    const active = this.activePage;
    if (!active) throw new Error('Load a PDF first.');
    const pdf = await this.openPdfJsDocument();
    const editableItems = await this.reconstructHtmlPageItem(pdf, active);

    this.htmlTextItems = [
      ...this.htmlTextItems.filter((item) => item.pageId !== active.id),
      ...editableItems,
    ];
    this.refreshView();
    this.htmlEditMode = true;
    this.selectedOverlayId = '';
    this.selectedHtmlTextId = '';
    this.clearInspectLayer();
    this.status = editableItems.length
      ? `HTML edit mode rebuilt ${editableItems.length} editable line(s). Edit directly on the page, then export HTML rebuild.`
      : 'This page has no extractable text, so HTML edit mode will keep it as an image.';
  }

  async reconstructAllHtmlFromCurrentPdf(): Promise<void> {
  
    if (!this.currentBytes.length) throw new Error('Load a PDF first.');
    const pdf = await this.openPdfJsDocument();
    const rebuilt = await this.reconstructAllHtmlPages();
    this.htmlEditMode = true;
    this.selectedOverlayId = '';
    this.selectedHtmlTextId = '';
    this.clearInspectLayer();
    this.status = `HTML edit mode rebuilt all pages with ${rebuilt} editable line(s).`;
  }

selectHtmlText(item: HtmlTextItem, event?: Event): void {

  event?.stopPropagation();

  this.selectedOverlayId = '';
  this.selectedHtmlTextId = item.id;
  this.trackingHtmlEditId = '';
  this.trackingOverlayEditId = '';



  // =====================================
  // CAPTURE REAL PDF BACKGROUND COLOR
  // before editing
  // =====================================

  if (!item.eraseColor) {


    const textarea =
      event?.currentTarget as HTMLElement;


    const pageElement =
      textarea?.closest('.pdf-page');


    const canvas =
      pageElement?.querySelector(
        'canvas'
      ) as HTMLCanvasElement;



    if (canvas) {


      item.eraseColor =
        this.samplePdfBackground(
          canvas,
          item
        );


      console.log(
        'PDF erase background:',
        item.eraseColor
      );

    }


  }



  let boldState =
    item.fontWeight === '700' ||
    item.originalFontWeight === '700';



  let italicState =
    item.fontStyle === 'italic' ||
    item.originalFontStyle === 'italic';



  let fontFamilyState =
    (item.fontFamily || 'Arial')
      .split(',')[0]
      .replace(/['"]/g,'')
      .trim();



  let bgColorState =
    item.backgroundColor || '#ffffff';





  if(event?.currentTarget){


    const textareaElement =
      event.currentTarget as HTMLTextAreaElement;


    const computedStyle =
      window.getComputedStyle(
        textareaElement
      );



    boldState =
      computedStyle.fontWeight === '700' ||
      computedStyle.fontWeight === 'bold' ||
      boldState;



    italicState =
      computedStyle.fontStyle === 'italic' ||
      italicState;




    const rawBrowserFont =
      computedStyle.fontFamily || '';



    fontFamilyState =
      rawBrowserFont
      .split(',')[0]
      .replace(/['"]/g,'')
      .trim();




    const currentBg =
      computedStyle.backgroundColor;



    if(
      currentBg &&
      currentBg !== 'transparent' &&
      currentBg !== 'rgba(0, 0, 0, 0)'
    ){


      bgColorState =
        this.convertToHex(
          currentBg
        );


    }

  }




  this.isBoldActive =
    boldState;


  this.isItalicActive =
    italicState;


  this.activeFontFamily =
    fontFamilyState;


  this.activeBackgroundColor =
    bgColorState;



  console.log(
    'Side Panel Font Selection Normalized:',
    this.activeFontFamily
  );

}
private samplePdfBackground(
 canvas:HTMLCanvasElement,
 item:HtmlTextItem
):string {


 const ctx =
   canvas.getContext('2d');


 if(!ctx)
   return '#ffffff';



 const x =
   Math.floor(
    item.originalX ?? item.x
   );


 const y =
   Math.floor(
    item.originalY ?? item.y
   );


 const w =
   Math.max(
    2,
    Math.floor(
      item.originalWidth ?? item.width
    )
   );


 const h =
   Math.max(
    2,
    Math.floor(
      item.originalHeight ?? item.height
    )
   );



 const data =
   ctx.getImageData(
     x,
     y,
     w,
     h
   ).data;




 let r=0,g=0,b=0,c=0;



 for(
   let i=0;
   i<data.length;
   i+=4
 ){

   const pr=data[i];
   const pg=data[i+1];
   const pb=data[i+2];


   const brightness =
     (pr+pg+pb)/3;



   // ignore text pixels

   if(brightness > 180){

     r+=pr;
     g+=pg;
     b+=pb;

     c++;

   }


 }



 if(!c)
   return '#ffffff';



 r=Math.round(r/c);
 g=Math.round(g/c);
 b=Math.round(b/c);



 return (
   '#' +
   [r,g,b]
   .map(
     v =>
     v.toString(16)
      .padStart(2,'0')
   )
   .join('')
 );

}
// ─── ADD THIS RGB TO HEX HELPER METHOD INSIDE YOUR COMPONENT CLASS ───
private convertToHex(rgbString: string): string {
  if (rgbString.startsWith('#')) return rgbString;
  
  const match = rgbString.match(/\d+/g);
  if (!match || match.length < 3) return '#ffffff';
  
  const r = parseInt(match[0], 10);
  const g = parseInt(match[1], 10);
  const b = parseInt(match[2], 10);
  
  return '#' + [r, g, b].map(x => {
    const hex = x.toString(16);
    return hex.length === 1 ? '0' + hex : hex;
  }).join('');
}



  focusTextField(event: Event): void {
    event.stopPropagation();
    const field = event.target as HTMLInputElement | HTMLTextAreaElement;
    if (!(field instanceof HTMLInputElement) && !(field instanceof HTMLTextAreaElement)) return;
    this.focusEditableField(field);
    this.showVirtualKeyboard();
    const length = field.value.length;
    try {
      field.setSelectionRange(length, length);
    } catch {
      // Some input types do not support selection ranges.
    }
    setTimeout(() => {
      this.focusEditableField(field);
      this.showVirtualKeyboard();
      try {
        field.setSelectionRange(length, length);
      } catch {
        // Some input types do not support selection ranges.
      }
    });
  }

  private focusEditableField(field: HTMLInputElement | HTMLTextAreaElement): void {
    try {
      field.focus({ preventScroll: true });
    } catch {
      field.focus();
    }
  }

  private showVirtualKeyboard(): void {
    const nav = navigator as Navigator & {
      virtualKeyboard?: {
        overlaysContent?: boolean;
        show?: () => void;
      };
    };
    if (!nav.virtualKeyboard) return;
    try {
      nav.virtualKeyboard.overlaysContent = true;
      nav.virtualKeyboard.show?.();
    } catch {
      // The Virtual Keyboard API is optional and varies across mobile browsers.
    }
  }

markHtmlTextEdit(
  item: HtmlTextItem
): void {


  if(
    item.text === item.originalText
  ){
    return;
  }


  if(
    this.trackingHtmlEditId !== item.id
  ){

    this.recordHistory();

    this.trackingHtmlEditId =
      item.id;

  }


  const page =
    this.activePage;


  const oldWidth =
    item.width;


  const originalWidth =
    item.originalWidth ?? item.width;


  const measuredWidth =
    this.measureHtmlTextWidth(item);



  let newWidth =
    Math.max(
      originalWidth,
      measuredWidth
    );



  if(page){


    const oldRight =
      item.x + oldWidth;


    const distanceRight =
      page.width - oldRight;



    //
    // close to right margin
    // expand LEFT instead of RIGHT
    //

    if(distanceRight < 40){


      const difference =
        newWidth - oldWidth;


      item.x =
        Math.max(
          0,
          item.x - difference
        );

    }



    if(
      item.x + newWidth >
      page.width
    ){

      newWidth =
        page.width - item.x;

    }

  }



  item.width =
    newWidth;



  item.height = Math.max(
    item.originalHeight,
    Math.ceil(item.text.split(/\r?\n/).length * item.size * 1.1),
  );


}

  markOverlayEdit(item: OverlayItem): void {
    if (this.trackingOverlayEditId === item.id) return;
    this.recordHistory();
    this.trackingOverlayEditId = item.id;
  }

  resetSelectedImageCrop(): void {
    const item = this.selectedOverlay;
    if (!item || item.kind !== 'image') return;
    this.recordHistory();
    item.cropX = 0;
    item.cropY = 0;
    item.cropWidth = 100;
    item.cropHeight = 100;
    this.status = 'Image crop reset.';
  }

  adjustSelectedImageCrop(amount: number): void {
    const item = this.selectedOverlay;
    if (!item || item.kind !== 'image') return;
    this.recordHistory();
    const nextX = Math.max(0, Math.min(45, (item.cropX ?? 0) + amount));
    const nextY = Math.max(0, Math.min(45, (item.cropY ?? 0) + amount));
    const nextWidth = Math.max(10, Math.min(100 - nextX, (item.cropWidth ?? 100) - amount * 2));
    const nextHeight = Math.max(10, Math.min(100 - nextY, (item.cropHeight ?? 100) - amount * 2));
    item.cropX = nextX;
    item.cropY = nextY;
    item.cropWidth = nextWidth;
    item.cropHeight = nextHeight;
    this.status = 'Image crop adjusted. Drag to move, corner handle to resize, Delete to remove.';
  }

  removeSelectedHtmlText(): void {
    const item = this.selectedHtmlText;
    if (!item) return;
    this.recordHistory();
    item.text = '';
    this.selectedHtmlTextId = '';
    this.status = 'HTML text fragment cleared and will be removed when saved.';
  }

  addShape(kind: 'rectangle' | 'square' | 'highlight' | 'ellipse' | 'line'): void {
    this.recordHistory();
    this.addOverlay(kind === 'square' ? 'rectangle' : kind, kind === 'square' ? 'square' : undefined);
    this.shapeMenuOpen = false;
  }

  addWhiteout(): void {
    this.recordHistory();
    this.addOverlay('rectangle', 'whiteout');
    this.shapeMenuOpen = false;
  }


  openInspectPopup(item: InspectTextItem, event: Event): void {
    event.stopPropagation();
    this.createInlineTextReplacement(item);
    this.clearInspectLayer();
    this.status = `Editing "${item.text}" at x:${Math.round(item.x)} y:${Math.round(item.y)}.`;
  }

  replaceInspectedText(item: InspectTextItem, event: Event): void {
    this.openInspectPopup(item, event);
  }

  private createInlineTextReplacement(item: InspectTextItem): void {
    

    const page = this.activePage;
    if (!page) return;
    const cover: OverlayItem = {
      id: this.createId(),
      pageId: page.id,
      kind: 'rectangle',
      text: '',
      x: Math.max(0, Math.round(item.x)),
      y: Math.max(0, Math.round(item.y)),
      width: Math.round(item.width),
      height: Math.round(item.height),
      size: item.size,
      color: '#ffffff',
      opacity: 1,
      locked: true,
    };
    const replacement: OverlayItem = {
      id: this.createId(),
      pageId: page.id,
      kind: 'text',
      text: item.text,
      x: Math.round(item.x),
      y: Math.max(0, Math.round(item.y)),
      width: Math.round(Math.max(24, item.width)),
      height: Math.round(Math.max(14, item.height)),
      size: Math.round(item.size),
      color: item.color ?? '#111827',
      opacity: 1,
      generatedFromText: true,
      fontFamily: item.fontFamily,
      fontWeight: item.fontWeight,
      fontStyle: item.fontStyle,
    };
    this.overlays = [...this.overlays, cover, replacement];
    this.selectedOverlayId = replacement.id;
  }

  private splitTextForInspection(text: string, x: number, y: number, width: number, height: number, size: number, id: string): InspectTextItem[] {
    const words = text.match(/\S+/g);
    if (!words || words.length <= 1) return [{ id, text, x, y, width, height, size }];
    const totalChars = Math.max(1, text.length);
    let cursor = x;
    return words.map((word, index) => {
      const leadingSpaces = index === 0 ? 0 : 1;
      cursor += width * (leadingSpaces / totalChars);
      const wordWidth = Math.max(4, width * (word.length / totalChars));
      const item = { id: `${id}-${index}`, text: word, x: cursor, y, width: wordWidth, height, size };
      cursor += wordWidth;
      return item;
    });
  }



  private inspectItemsFromTextContent(content: { items: unknown[]; styles?: Record<string, PdfTextStyleLike> }, viewport: PdfViewportLike, pageId: string): InspectTextItem[] {
    return this.textConverter.rawItemsFromTextContent(content, viewport, pageId)
      .flatMap((item) => this.splitTextForInspection(item.text, item.x, item.y, item.width, item.height, item.size, item.id));
  }















  private applyHtmlItemBackgrounds(items: HtmlTextItem[], canvas: HTMLCanvasElement, scale: number): HtmlTextItem[] {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return items;
    return items.map((item) => {
      // Read the ink from the clean PDF render before the editable HTML layer
      // replaces it. This preserves colored text and the source font color.
      const sampledColor = this.sampleRenderedTextColor(context, item, scale);
      const color = item.textDecoration === 'underline' ? (item.color ?? '#0000ee') : sampledColor;
      return {
        ...item,
        color,
        originalColor: color,
        backgroundColor:'transparent',
        textAlign: 'left',
      };
    });
  }

  private sampleRenderedTextColor(
    context: CanvasRenderingContext2D,
    item: Pick<HtmlTextItem, 'x' | 'y' | 'width' | 'height'>,
    scale: number,
  ): string {
    const canvas = context.canvas;
    const left = Math.max(0, Math.floor((item.x - 1) * scale));
    const top = Math.max(0, Math.floor((item.y - 1) * scale));
    const right = Math.min(canvas.width, Math.ceil((item.x + item.width + 1) * scale));
    const bottom = Math.min(canvas.height, Math.ceil((item.y + item.height + 1) * scale));
    if (right <= left || bottom <= top) return '#111111';

    const pixels = context.getImageData(left, top, right - left, bottom - top).data;
    const colorCounts = new Map<number, number>();
    for (let index = 0; index < pixels.length; index += 4) {
      const red = pixels[index];
      const green = pixels[index + 1];
      const blue = pixels[index + 2];
      if (pixels[index + 3] < 128 || (red > 244 && green > 244 && blue > 244)) continue;
      if ((red * 0.299 + green * 0.587 + blue * 0.114) > 232) continue;
      const key = (Math.round(red / 16) << 8) | (Math.round(green / 16) << 4) | Math.round(blue / 16);
      colorCounts.set(key, (colorCounts.get(key) ?? 0) + 1);
    }

    let mostCommon = 0;
    let count = 0;
    for (const [key, amount] of colorCounts) {
      if (amount > count) { mostCommon = key; count = amount; }
    }
    if (!count) return '#111111';
    const hex = (value: number) => Math.min(255, value * 16).toString(16).padStart(2, '0');
    return `#${hex((mostCommon >> 8) & 15)}${hex((mostCommon >> 4) & 15)}${hex(mostCommon & 15)}`;
  }

  private isColoredText(color?: string): boolean {
    const value = (color ?? '').toLowerCase();
    return !!value && !['#000000', '#111111', '#172033'].includes(value);
  }

  private replaceGraphicHtmlItemsWithImages(pageItem: PageItem, items: HtmlTextItem[], canvas: HTMLCanvasElement, scale: number): HtmlTextItem[] {
    const imageItems = items
      .filter((item) => this.shouldRenderHtmlItemAsImage(item))
      .flatMap((item) => [
        this.createGraphicCoverOverlay(pageItem, item),
        this.createImageOverlayFromCanvasArea(pageItem, item, canvas, scale),
      ]);
    if (imageItems.length) {
      this.overlays = [
        ...this.overlays.filter((overlay) => !(overlay.pageId === pageItem.id && overlay.generatedFromText && (overlay.text === 'Rendered object' || overlay.text === 'Rendered object cover'))),
        ...imageItems,
      ];
    }
    return items.filter((item) => !this.shouldRenderHtmlItemAsImage(item));
  }

  private createGraphicCoverOverlay(pageItem: PageItem, item: HtmlTextItem): OverlayItem {
    const padding = Math.max(3, Math.round(item.size * 0.18));
    return {
      id: this.createId(),
      pageId: pageItem.id,
      kind: 'rectangle',
      text: 'Rendered object cover',
      x: Math.max(0, item.x - padding),
      y: Math.max(0, item.y - padding),
      width: Math.max(8, item.width + padding * 2),
      height: Math.max(8, item.height + padding * 2),
      size: item.size,
      color: item.backgroundColor,
      opacity: 1,
      locked: true,
      generatedFromText: true,
    };
  }

  private createImageOverlayFromCanvasArea(pageItem: PageItem, item: HtmlTextItem, canvas: HTMLCanvasElement, scale: number): OverlayItem {
    const padding = Math.max(3, Math.round(item.size * 0.18));
    const sx = Math.max(0, Math.floor((item.x - padding) * scale));
    const sy = Math.max(0, Math.floor((item.y - padding) * scale));
    const sw = Math.min(canvas.width - sx, Math.ceil((item.width + padding * 2) * scale));
    const sh = Math.min(canvas.height - sy, Math.ceil((item.height + padding * 2) * scale));
    const crop = document.createElement('canvas');
    crop.width = Math.max(1, sw);
    crop.height = Math.max(1, sh);
    const context = crop.getContext('2d');
    context?.drawImage(canvas, sx, sy, sw, sh, 0, 0, crop.width, crop.height);
    return {
      id: this.createId(),
      pageId: pageItem.id,
      kind: 'image',
      text: 'Rendered object',
      x: Math.max(0, item.x - padding),
      y: Math.max(0, item.y - padding),
      width: Math.max(8, item.width + padding * 2),
      height: Math.max(8, item.height + padding * 2),
      size: item.size,
      color: '#111827',
      opacity: 1,
      imageData: crop.toDataURL('image/png'),
      imageType: 'png',
      cropX: 0,
      cropY: 0,
      cropWidth: 100,
      cropHeight: 100,
      generatedFromText: true,
    };
  }

  private shouldRenderHtmlItemAsImage(item: HtmlTextItem): boolean {
    if (item.textDecoration === 'underline') return false;
    if (this.isDarkColor(item.backgroundColor)) return false;
    const textColor = this.hexToRgbValues(item.color ?? '');
    if (textColor && textColor[2] > 140 && textColor[0] < 80) return false;
    return this.isGraphicBackground(item.backgroundColor);
  }

  private isDarkColor(color: string): boolean {
    const rgbValue = this.hexToRgbValues(color);
    if (!rgbValue) return false;
    const [red, green, blue] = rgbValue;
    return (red * 299 + green * 587 + blue * 114) / 1000 < 138;
  }

  private isGraphicBackground(color: string): boolean {
    const rgbValue = this.hexToRgbValues(color);
    if (!rgbValue) return false;
    const [red, green, blue] = rgbValue;
    const max = Math.max(red, green, blue);
    const min = Math.min(red, green, blue);
    const brightness = (red * 299 + green * 587 + blue * 114) / 1000;
    return brightness < 242 && max - min > 18;
  }

  private sampleCanvasColor(context: CanvasRenderingContext2D, item: Pick<HtmlTextItem, 'x' | 'y' | 'width' | 'height'>, scale: number): string {
    const canvas = context.canvas;
    const samplePoints: [number, number][] = [];
    for (const xRatio of [0.08, 0.22, 0.5, 0.78, 0.92]) {
      for (const yRatio of [0.08, 0.22, 0.5, 0.78, 0.92]) {
        samplePoints.push([item.x + item.width * xRatio, item.y + item.height * yRatio]);
      }
    }
    const colors = samplePoints.map(([x, y]) => {
      const px = Math.max(0, Math.min(canvas.width - 1, Math.round(x * scale)));
      const py = Math.max(0, Math.min(canvas.height - 1, Math.round(y * scale)));
      return Array.from(context.getImageData(px, py, 1, 1).data).slice(0, 3);
    });
    const colored = colors.filter(([red, green, blue]) => {
      const brightness = (red * 299 + green * 587 + blue * 114) / 1000;
      return brightness > 30 && brightness < 245 && Math.max(red, green, blue) - Math.min(red, green, blue) > 18;
    });
    const candidates = colored.length >= 3 ? colored : colors;
    const [red, green, blue] = candidates
      .sort((a, b) => this.colorScore(b) - this.colorScore(a))[0];
    return `#${red.toString(16).padStart(2, '0')}${green.toString(16).padStart(2, '0')}${blue.toString(16).padStart(2, '0')}`;
  }

  private colorScore([red, green, blue]: number[]): number {
    const brightness = (red * 299 + green * 587 + blue * 114) / 1000;
    const saturation = Math.max(red, green, blue) - Math.min(red, green, blue);
    return saturation > 18 && brightness < 245 ? saturation * 3 + brightness : brightness;
  }

  private linkRectsFromAnnotations(annotations: unknown[], viewport: PdfViewportLike): LinkRect[] {
    return annotations
      .filter((annotation): annotation is PdfAnnotationLike => {
        const item = annotation as PdfAnnotationLike;
        return Array.isArray(item.rect) && (item.subtype === 'Link' || item.annotationType === 2 || !!item.url || !!item.unsafeUrl);
      })
      .map((annotation) => {
        const rect = viewport.convertToViewportRectangle ? viewport.convertToViewportRectangle(annotation.rect ?? []) : annotation.rect ?? [];
        const [x1, y1, x2, y2] = rect;
        return {
          x: Math.min(x1, x2),
          y: Math.min(y1, y2),
          width: Math.abs(x2 - x1),
          height: Math.abs(y2 - y1),
        };
      })
      .filter((rect) => rect.width > 0 && rect.height > 0);
  }





  private normalizedCssColor(value: string): string | undefined {
    const match = value.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
    if (!match) return undefined;
    const red = Number(match[1]).toString(16).padStart(2, '0');
    const green = Number(match[2]).toString(16).padStart(2, '0');
    const blue = Number(match[3]).toString(16).padStart(2, '0');
    return `#${red}${green}${blue}`;
  }

  async loadFromUrl(url: string, name: string): Promise<void> {
    const response = await fetch(url);
    if (!response.ok) throw new Error('Could not load sample PDF.');
    await this.loadBytes(new Uint8Array(await response.arrayBuffer()), name);
  }
private pdfFonts: PdfFontDefinition[] = [];
private async loadBytes(bytes: Uint8Array, name: string): Promise<void> {
  const documentEpoch = ++this.pdfDocumentEpoch;
  this.invalidateThumbnailRenders();
  this.busy = true;
  this.busyLabel = 'Loading PDF';
  this.status = 'Loading PDF...';
  this.refreshView();
  this.releaseCanvasMemory();
  await this.resetCachedPdfDocument();
  if (documentEpoch !== this.pdfDocumentEpoch) return;
  this.currentBytes = bytes;
  setTimeout(() => { this.fileName = name; });
  this.overlays = [];
  this.htmlTextItems = [];
  this.htmlPageBackgrounds = {};
  this.undoStack = [];
  this.redoStack = [];
  this.selectedHtmlTextId = '';
  this.htmlEditMode = true;

  // =========================================================================
  // 🚀 CRITICAL FIX: Ensure 15,000-line Font Database is fully loaded first
  // =========================================================================
  try {
    this.status = 'Synchronizing typography engine...';
    this.refreshView();
    // Converts the observable stream into a standard promise loop statement
    // to guarantee font parameters exist before conversion begins
    await this.fontService.loadFontsFromAssets().toPromise();
  } catch (fontError) {
    if (!this.toolboxOnly) console.warn('Typography asset synchronization delayed. Falling back to native system metrics.', fontError);
  }

this.pdfFonts = await this.pdfFontDictionary.extract(bytes);

if (documentEpoch !== this.pdfDocumentEpoch) return;

this.pdfFontDictionary.compileGlobalDocumentFontHeaderStyle(this.pdfFonts);
  const pdf = await this.openPdfJsDocument(bytes);
if (documentEpoch !== this.pdfDocumentEpoch) return;
  // Reuse the document used to read page dimensions for reconstruction and
  // active-page renders. Opening another full PDF.js worker per route can
  // multiply memory use sharply for large PDFs.
  this.pdfDocumentCache = pdf;
//console.log('PDF loaded:', pdf);
  this.pages = [];
  this.sourcePageCount = pdf.numPages;
  for (let index = 1; index <= pdf.numPages; index += 1) {
    const page = await pdf.getPage(index);
    if (documentEpoch !== this.pdfDocumentEpoch) return;

    const viewport = page.getViewport({ scale: 1 });
    this.pages.push({
      id: this.createId(),
      sourceIndex: index - 1,
      rotation: 0,
      selected: false,
      width: viewport.width,
      height: viewport.height,
    });
  }
  this.activePageId = this.pages[0]?.id ?? '';
  this.busyLabel = 'Converting PDF';
  this.status = 'Converting PDF and preparing editable text...';
  this.refreshView();

  // Reconstruct engines now have a fully primed font registry map to process elements
  const rebuilt =  await this.reconstructAllHtmlPages();
  if (documentEpoch !== this.pdfDocumentEpoch) return;

  this.status = `${name} loaded with ${this.pages.length} page(s). HTML rebuilt ${rebuilt} editable line(s).`;
  this.busy = false;
  this.busyLabel = '';
  this.fitZoomForMobile();
  this.queueActiveRender();
  this.queueThumbRender();
  this.trackingHtmlEditId = '';
  this.trackingOverlayEditId = '';
}



private async reconstructAllHtmlPages(): Promise<number> {


  const allItems: HtmlTextItem[] = [];
  const pdf = await this.getPdfDocument();


  // extract once for whole PDF
  const mupdfItems =
    await this.mupdfService.extractFonts(
      this.currentBytes
    );





  for(const pageItem of this.pages){


    const pageFonts =
      mupdfItems.filter(
        item =>
          item.page === pageItem.sourceIndex + 1
      );


    let htmlItems =
      this.textConverter.htmlItemsFromMuPdf(

        pageFonts,

        pageItem.id

      );

    if (htmlItems.some(item => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(item.text))) {
      const pageNumber = pageItem.sourceIndex + 1;
      const pdfJsPage = await pdf.getPage(pageNumber);
      const viewport = pdfJsPage.getViewport({ scale: 1, rotation: pageItem.rotation });
      const content = await pdfJsPage.getTextContent();
      let pdfJsRuns = this.textConverter.rawItemsFromTextContent(content, viewport, pageItem.id);
      try {
        const legacyRuns = await this.getLegacyPdfJsTextRuns(pageNumber, pageItem.id, pageItem.rotation);
        if (legacyRuns.some(run => run.text.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(run.text))) {
          pdfJsRuns = legacyRuns;
          if (!this.toolboxOnly) console.info(`[Main screen] Using legacy PDF.js text extraction for page ${pageNumber}.`);
        }
      } catch (error) {
        if (!this.toolboxOnly) console.warn(`[Main screen] Could not run the legacy PDF.js text fallback on page ${pageNumber}.`, error);
      }
      htmlItems = this.repairCorruptedHtmlText(htmlItems, pdfJsRuns);
    }



    allItems.push(
      ...htmlItems
    );


  }



  this.htmlTextItems =
    allItems;



  if (!this.toolboxOnly) {
    console.log('HTML layer:', this.htmlTextItems);
  }



  this.refreshView();


  return allItems.length;

}
  private async reconstructActiveHtmlPage(pdf: { getPage: (pageNumber: number) => Promise<{ getViewport: (options: { scale: number; rotation?: number }) => PdfViewportLike; getTextContent: () => Promise<{ items: unknown[]; styles?: Record<string, PdfTextStyleLike> }>; getAnnotations: (options?: { intent: string }) => Promise<unknown[]> }> }): Promise<number> {

    const active = this.activePage;
    if (!active) return 0;
    const items = await this.reconstructHtmlPageItem(pdf, active);
    this.htmlTextItems = [
      ...this.htmlTextItems.filter((item) => item.pageId !== active.id),
      ...items,
    ];
    this.refreshView();
    return items.length;
  }


private isRendering = false; // Add this class variable

private async ensureActiveHtmlRebuild(): Promise<void> {
  // 1. Guard Clause: Prevent overlapping operations
  if (this.isRendering) return;
  
  const active = this.activePage;
  if (!active || this.htmlTextItems.some((item) => item.pageId === active.id)) return;

  // 2. State setup
  this.isRendering = true;
  let isCancelled = false;
  this.activeRenderTask = { cancel: () => { isCancelled = true; } };

  try {
    // 3. Mobile-specific memory settle delay
    if (this.isMobileScreen()) {
      await new Promise(r => setTimeout(r, 300));
    }
    if (isCancelled) return;

    const pdf = await this.getPdfDocument();
    if (isCancelled) return;

    // Use a try-catch for the specific rebuild logic
    const rebuiltCount = await this.reconstructActiveHtmlPage(pdf);
    
    if (isCancelled) return;

    if (rebuiltCount > 0) {
      this.status = `HTML edit mode rebuilt ${rebuiltCount} editable line(s).`;
    } else {
      this.status = "Document loaded, but no editable text layer found.";
    }
    
    this.refreshView();
  } catch (err) {
    console.error("Rebuild failed:", err);
    this.status = "Rebuild failed: Memory limited.";
  } finally {
    // 4. Always reset state
    this.isRendering = false;
    this.activeRenderTask = undefined;
    this.refreshView();
  }
}
// Helper method to asynchronously convert canvas to an Object URL
private canvasToBlobUrl(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve, reject) => {
    // Using JPEG with 0.8 quality drastically reduces memory payload compared to PNG
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(URL.createObjectURL(blob));
      } else {
        reject(new Error('Canvas to Blob conversion failed'));
      }
    }, 'image/jpeg', 0.8); 
  });
}

private async reconstructHtmlPageItem(
  pdf: any,
  pageItem: PageItem
): Promise<HtmlTextItem[]> {
  let extractedItems: HtmlTextItem[] = [];

  try {
    const {
    page,
    viewport,
    content,
    annotations,
    operatorList
} = await this.runPdfOutsideAngular(async () => {

    const page = await pdf.getPage(pageItem.sourceIndex + 1);

    return {

        page,

        viewport: page.getViewport({
            scale: 1,
            rotation: pageItem.rotation
        }),

        content: await page.getTextContent(),

        annotations: await page.getAnnotations({
            intent: 'display'
        }),

        operatorList: await page.getOperatorList()

    };

});

const mupdfRuns =
  await this.mupdfService.extractFonts(
    this.currentBytes
  );
  const pdfJsHasBrokenText = (content.items as unknown[]).some(item => {
    const text = this.textConverter.isPdfTextItem(item) ? item.str : '';
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(text);
  });
  extractedItems =
  this.textConverter.htmlItemsFromMuPdf(
    mupdfRuns.filter(
      item => item.page === (pageItem.pageNumber ?? pageItem.sourceIndex + 1)
    ),
    pageItem.id,
    this.linkRectsFromAnnotations(
      annotations,
      viewport
    )
  );
  let pdfJsTextRuns = this.textConverter.rawItemsFromTextContent(content, viewport, pageItem.id);
  if (extractedItems.some(item => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(item.text))) {
    try {
      const legacyRuns = await this.getLegacyPdfJsTextRuns(pageItem.sourceIndex + 1, pageItem.id, pageItem.rotation);
      if (legacyRuns.some(run => run.text.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(run.text))) {
        pdfJsTextRuns = legacyRuns;
        if (!this.toolboxOnly) console.info('[Main screen] Using legacy PDF.js text extraction for this page; the current PDF.js build returned corrupted text.');
      }
    } catch (error) {
      if (!this.toolboxOnly) console.warn('[Main screen] Legacy PDF.js text extraction could not be used.', error);
    }
  }
  extractedItems = this.repairCorruptedHtmlText(extractedItems, pdfJsTextRuns);
  const hasBrokenText = pdfJsHasBrokenText || extractedItems.some(item => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(item.text));
  const hasHindiText = extractedItems.some(item => /[\u0900-\u097f]/.test(item.text));
    // extractedItems = this.textConverter.htmlItemsFromTextContent(
    //   content, 
    //   viewport, 
    //   pageItem.id, 
    //   this.linkRectsFromAnnotations(annotations, viewport),
    //   operatorList
    // );

    const rebuildScale = this.isMobileScreen()
      ? Math.min(this.effectiveHtmlBackgroundScale(), this.safePdfRenderScale(pageItem.width, pageItem.height, 1.15))
      : this.effectiveHtmlBackgroundScale();

    // 1. Render the clean base canvas for the visible background layout
    const visibleBackgroundCanvas = await this.runPdfOutsideAngular(() => this.renderPageCanvas(pageItem, rebuildScale));

    // 2. CRITICAL FIX: Create a temporary clone canvas for post-processing and analysis
    // This blocks downstream methods from stamping duplicate text paths onto your visible background image
    const processingCanvas = document.createElement('canvas');
    processingCanvas.width = visibleBackgroundCanvas.width;
    processingCanvas.height = visibleBackgroundCanvas.height;
    
    const processingCtx = processingCanvas.getContext('2d');
    if (processingCtx) {
      processingCtx.drawImage(visibleBackgroundCanvas, 0, 0);
    }

    // 3. Feed the temporary processing canvas to your downstream functions
    const items = this.applyHtmlItemBackgrounds(extractedItems, processingCanvas, rebuildScale);
    if (!this.toolboxOnly) {
      console.groupCollapsed(`[Main screen] Extracted text layer — page ${pageItem.pageNumber ?? pageItem.sourceIndex + 1}`);
      console.table(items.map(item => ({
        text: item.text,
        x: Number(item.x.toFixed(2)), y: Number(item.y.toFixed(2)),
        width: Number(item.width.toFixed(2)), height: Number(item.height.toFixed(2)),
        fontFamily: item.exactFont || item.fontFamily,
        fontWeight: item.fontWeight, fontStyle: item.fontStyle,
        color: item.color,
      })));
      console.groupEnd();
    }
    const graphicFilteredItems = this.replaceGraphicHtmlItemsWithImages(pageItem, items, processingCanvas, rebuildScale);

    let fallbackItems = graphicFilteredItems;
    if (hasBrokenText || hasHindiText || (!fallbackItems.length && this.isMobileScreen())) {
      const replaceItems = hasBrokenText || hasHindiText
        // Hindi alone is not a reason to OCR-replace a text run. Keep valid
        // Devanagari text from the PDF.js repair path and OCR only actual
        // replacement/control characters.
        ? graphicFilteredItems.filter(item => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(item.text))
        : [];
      const ocrItems: HtmlTextItem[] = [];
      if (replaceItems.length) {
        for (const target of replaceItems) {
          const padding = Math.max(3, target.size * 0.35);
          const sx = Math.max(0, Math.floor((target.x - padding) * rebuildScale));
          const sy = Math.max(0, Math.floor((target.y - padding) * rebuildScale));
          const sw = Math.min(processingCanvas.width - sx, Math.ceil((target.width + padding * 2) * rebuildScale));
          const sh = Math.min(processingCanvas.height - sy, Math.ceil((target.height + padding * 2) * rebuildScale));
          if (sw <= 0 || sh <= 0) continue;
          const crop = document.createElement('canvas');
          crop.width = sw * 3;
          crop.height = sh * 3;
          const context = crop.getContext('2d');
          context?.imageSmoothingEnabled && (context.imageSmoothingEnabled = false);
          context?.drawImage(processingCanvas, sx, sy, sw, sh, 0, 0, crop.width, crop.height);
          const lines = await this.ocrCanvasToHtmlItems(crop, pageItem.id);
          const recognized = lines.map((line, index) => ({
            ...line,
            id: `${target.id}-ocr-${index}`,
            text: line.text.replace(/[\u0000-\u001f\ufffd]/g, '').trim(),
            x: target.x,
            y: target.y,
            width: target.width,
            height: target.height,
            size: target.size,
            originalX: target.x,
            originalY: target.y,
            originalWidth: target.width,
            originalHeight: target.height,
          })).filter(line => line.text.length > 0);
          ocrItems.push(...recognized);
        }
      } else if (!fallbackItems.length && this.isMobileScreen()) {
        ocrItems.push(...await this.ocrCanvasToHtmlItems(processingCanvas, pageItem.id));
      }
      if (ocrItems.length) {
        fallbackItems = [
          ...graphicFilteredItems.filter(item => !replaceItems.includes(item)),
          ...ocrItems,
        ];
      }
    }

    // 4. Convert the pristine, unmodified base canvas to the background URL
    const backgroundUrl = await this.canvasToBlobUrl(visibleBackgroundCanvas);
    this.htmlPageBackgrounds[pageItem.id] = backgroundUrl;

    // 5. Explicitly clear all canvas memory buffers to prevent leaks
    visibleBackgroundCanvas.width = 0;
    visibleBackgroundCanvas.height = 0;
    processingCanvas.width = 0;
    processingCanvas.height = 0;

    // ─── FINAL PIPELINE INTERCEPT ───
    const activeOutputItems = fallbackItems.length ? fallbackItems : graphicFilteredItems;

    // ─── UPDATE THIS INSIDE THE FINAL RETURN OF reconstructHtmlPageItem ───
    const universallyCorrectedItems = activeOutputItems.map(item => {
      const bg = (item.backgroundColor || '').replace(/\s+/g, '').toLowerCase();
      const textFill = (item.color || '').replace(/\s+/g, '').toLowerCase();

      const hasActiveBackground = bg !== 'transparent' && bg !== '#ffffff' && bg !== 'rgba(0,0,0,0)';
      const isDarkDefaultText = /^(#111111|#000000|rgb\(17,17,17\)|rgb\(0,0,0\))$/.test(textFill);

      if (hasActiveBackground && isDarkDefaultText) {
        const realTextColor = item.backgroundColor;
        
        return {
          ...item,
          color: realTextColor,
          backgroundColor: 'transparent',
          originalColor: realTextColor,
          originalFontWeight: item.fontWeight || '700'
        };
      }
      
      return { ...item, backgroundColor: 'transparent' };
    });


    return universallyCorrectedItems;

  } catch (error) {
    console.error('Failed to reconstruct HTML page item:', error);
    delete this.htmlPageBackgrounds[pageItem.id];
    return extractedItems; 
  }
}


  private legacyTextRuntimePromise?: Promise<typeof pdfjsLib>;
  private legacyTextDocumentBytes?: Uint8Array;
  private legacyTextDocumentPromise?: Promise<{ numPages: number; getPage: (pageNumber: number) => Promise<any>; destroy?: () => Promise<void> }>;

  private async getLegacyPdfJsTextRuns(pageNumber: number, pageId: string, rotation: number): Promise<InspectTextItem[]> {
    if (!this.legacyTextRuntimePromise) {
      this.legacyTextRuntimePromise = (async () => {
        const moduleUrl = new URL('/old/pdf.min.js', window.location.href).href;
        const runtime = await import(moduleUrl) as typeof pdfjsLib;
        (runtime.GlobalWorkerOptions as { workerSrc: string }).workerSrc = '/old/pdf.worker.min.js';
        return runtime;
      })();
    }

    if (this.legacyTextDocumentBytes !== this.currentBytes || !this.legacyTextDocumentPromise) {
      const previousDocument = this.legacyTextDocumentPromise;
      this.legacyTextDocumentBytes = this.currentBytes;
      this.legacyTextDocumentPromise = (async () => {
        void previousDocument?.then(document => document.destroy?.()).catch(() => undefined);
        const runtime = await this.legacyTextRuntimePromise!;
        const loadingTask = runtime.getDocument({
          data: this.currentBytes.slice(),
          password: this.openPassword || undefined,
        } as unknown as Parameters<typeof pdfjsLib.getDocument>[0]);
        loadingTask.onPassword = (updatePassword: (password: string) => void, reason: number) => {
          const password = window.prompt(
            reason === 2 ? 'Incorrect PDF password. Enter it again:' : 'Enter the PDF open password:',
            this.openPassword,
          );
          if (password === null) throw new Error('PDF password required.');
          this.openPassword = password;
          updatePassword(password);
        };
        return loadingTask.promise as Promise<{ numPages: number; getPage: (pageNumber: number) => Promise<any>; destroy?: () => Promise<void> }>;
      })();
    }

    const document = await this.legacyTextDocumentPromise;
    const page = await document.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1, rotation });
    const content = await page.getTextContent();
    return this.textConverter.rawItemsFromTextContent(content, viewport, pageId);
  }

  private repairCorruptedHtmlText(items: HtmlTextItem[], pdfJsRuns: InspectTextItem[]): HtmlTextItem[] {
    const invalidText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/;
    const validRuns = pdfJsRuns.filter(run => run.text.trim() && !invalidText.test(run.text));
    return items.map(item => {
      if (!invalidText.test(item.text)) return item;
      const centerY = item.y + item.height / 2;
      const match = validRuns
        .map(run => {
          const xOverlap = Math.max(0, Math.min(item.x + item.width, run.x + run.width) - Math.max(item.x, run.x));
          const yOverlap = Math.max(0, Math.min(item.y + item.height, run.y + run.height) - Math.max(item.y, run.y));
          const yDistance = Math.abs(centerY - (run.y + run.height / 2));
          const xDistance = Math.abs(item.x - run.x);
          return { run, yDistance, xDistance, score: xOverlap * 2 + yOverlap - xDistance - yDistance * 2 };
        })
        .filter(candidate => candidate.yDistance <= Math.max(item.height, candidate.run.height) * 1.25
          && candidate.xDistance <= Math.max(20, item.width * 1.5))
        .sort((a, b) => b.score - a.score)[0];
      if (!match) return item;

      if (!this.toolboxOnly) {
        console.info('[Main screen] Repaired corrupted MuPDF text with PDF.js text at the matching position.', {
          originalText: item.text,
          replacementText: match.run.text,
          x: item.x,
          y: item.y,
          fontFamily: item.exactFont || item.fontFamily,
        });
      }
      return { ...item, text: match.run.text, originalText: match.run.text };
    });
  }

  private async ocrCanvasToHtmlItems(canvas: HTMLCanvasElement, pageId: string): Promise<HtmlTextItem[]> {
    try {
      const worker = await createWorker('eng+hin', 1, { logger: () => undefined });
      await worker.setParameters({ tessedit_pageseg_mode: '7' as never });
      const { data } = await worker.recognize(canvas);
      await worker.terminate();

      const words = (data as typeof data & { words?: Array<{ text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }> }).words ?? [];
      const usableWords = words.filter(word => word.text.trim() && word.confidence >= 25);
      if (!usableWords.length) {
        const recognizedText = data.text.split(/\r?\n/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
        if (!recognizedText.length) return [];
        const lineHeight = Math.max(10, canvas.height / recognizedText.length);
        return recognizedText.map((line, index) => {
          const size = Math.max(8, Math.min(24, lineHeight * 0.72));
          return {
            id: `${pageId}-ocr-text-${index}`, pageId, text: line,
            x: 0, y: index * lineHeight, width: canvas.width, height: lineHeight,
            originalX: 0, originalY: index * lineHeight, originalWidth: canvas.width, originalHeight: lineHeight,
            size, fontFamily: /[\u0900-\u097f]/.test(line) ? 'Noto Sans Devanagari, Nirmala UI, Mangal, sans-serif' : 'Arial, Helvetica, sans-serif',
            fontWeight: '400', fontStyle: 'normal', color: '#111111', backgroundColor: '#ffffff',
            originalText: line, originalSize: size, originalColor: '#111111', originalFontWeight: '400',
            originalFontFamily: /[\u0900-\u097f]/.test(line) ? 'Noto Sans Devanagari, Nirmala UI, Mangal, sans-serif' : 'Arial, Helvetica, sans-serif',
            originalFontStyle: 'normal', textAlign: 'left' as const,
          };
        });
      }
      const lineGroups: typeof usableWords[] = [];
      for (const word of [...usableWords].sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0)) {
        let line = lineGroups.find(group => Math.abs(group[0].bbox.y0 - word.bbox.y0) < Math.max(8, (word.bbox.y1 - word.bbox.y0) * 0.55));
        if (!line) lineGroups.push(line = []);
        line.push(word);
      }
      return lineGroups.map((group, index) => {
        group.sort((a, b) => a.bbox.x0 - b.bbox.x0);
        const line = group.map(word => word.text.trim()).join(' ');
        const x = group[0].bbox.x0;
        const y = Math.min(...group.map(word => word.bbox.y0));
        const width = Math.max(12, Math.max(...group.map(word => word.bbox.x1)) - x);
        const height = Math.max(10, Math.max(...group.map(word => word.bbox.y1)) - y);
        const size = Math.max(8, height * (canvas.width > 1000 ? 0.55 : 0.85));


  return {

    id:
      `${pageId}-ocr-${index}`,

    pageId,

    text:
      line,


    x,

    y,

    width,

    height,


    // needed for export erase
    originalX:
      x,

    originalY:
      y,

    originalWidth:
      width,

    originalHeight:
      height,


    size,


    fontFamily:
      /[\u0900-\u097f]/.test(line) ? 'Noto Sans Devanagari, Nirmala UI, Mangal, sans-serif' : 'Arial, Helvetica, sans-serif',


    fontWeight:
      '400',


    fontStyle:
      'normal',


    color:
      '#111111',


    backgroundColor:
      '#ffffff',



    originalText:
      line,


    originalSize:
      size,


    originalColor:
      '#111111',


    originalFontWeight:
      '400',

    originalFontFamily:
      /[\u0900-\u097f]/.test(line) ? 'Noto Sans Devanagari, Nirmala UI, Mangal, sans-serif' : 'Arial, Helvetica, sans-serif',


    originalFontStyle:
      'normal',


    textAlign:
      'left' as const

  };

});
    } catch (error) {
      console.warn('OCR fallback failed:', error);
      this.status = `Hindi OCR could not run: ${error instanceof Error ? error.message : String(error)}`;
      return [];
    }
  }

  private async renderActivePage(): Promise<void> {
    const token = ++this.activeRenderToken;
    const active = this.activePage;
    const canvas = this.mainCanvas?.nativeElement;
    if (!active || !canvas || !this.currentBytes.length) return;
    this.activeRenderTask?.cancel();
    if (this.isMobileScreen()) this.clearCanvas(canvas);
    const requestedScale = window.innerWidth <= 760
      ? Math.min(2, Math.max(1.25, window.devicePixelRatio))
      : Math.min(4, Math.max(2.4, window.devicePixelRatio * 1.6));
    const renderScale = this.safePdfRenderScale(active.width, active.height, requestedScale);
    const context = canvas.getContext('2d');
    if (!context) return;
    if (token !== this.activeRenderToken) return;
    if (active.blank) {
      this.paintBlankCanvas(canvas, context, active, renderScale);
      return;
    }
    const pdf = await this.getPdfDocument();
    const page = await this.runPdfOutsideAngular(() => pdf.getPage(active.sourceIndex + 1));
    const viewport = page.getViewport({ scale: renderScale, rotation: active.rotation });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${active.width * this.zoom}px`;
    canvas.style.height = `${active.height * this.zoom}px`;
    const renderTask = page.render({ canvas, canvasContext: context, viewport });
    this.activeRenderTask = renderTask;
    try {
      await this.runPdfOutsideAngular(() => renderTask.promise);
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (token === this.activeRenderToken && name !== 'RenderingCancelledException') {
        this.status = error instanceof Error ? error.message : 'Could not render this PDF page on this screen.';
      }
    } finally {
      if (this.activeRenderTask === renderTask) this.activeRenderTask = undefined;
    }
  }
private renderingThumbs = false;
private thumbRenderTasks = new Map<number, any>();


private async renderThumbs(
  scale = this.isMobileScreen() ? 0.18 : 0.24
): Promise<void> {

  if (this.renderingThumbs) {
    this.thumbnailRenderPending = true;
    return;
  }

  const thumbnailEpoch = this.thumbnailRenderEpoch;
  this.renderingThumbs = true;
  this.thumbnailRenderPending = false;

  try {

    if (!this.currentBytes?.length) {
      return;
    }

    // Wait for Angular to render the thumbnail canvases
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (thumbnailEpoch !== this.thumbnailRenderEpoch) return;

    const canvases = this.thumbCanvases.toArray();

    const canvasesByPageId = new Map(
      canvases.map((item) => [item.nativeElement.dataset['pageId'] ?? '', item.nativeElement]),
    );

    if (!canvasesByPageId.size && this.pages.some((page) => !page.thumb)) {
      this.thumbnailRenderPending = true;
      return;
    }

    const pdf = await this.getPdfDocument();
    if (thumbnailEpoch !== this.thumbnailRenderEpoch) return;

    const quality = this.isMobileScreen() ? 0.5 : 0.7;
    const dpr = this.isMobileScreen()
      ? 1
      : Math.min(window.devicePixelRatio || 1, 2);

    for (let index = 0; index < this.pages.length; index++) {
      if (thumbnailEpoch !== this.thumbnailRenderEpoch) return;

      const item = this.pages[index];
      if (item.thumb) continue;
      const canvas = canvasesByPageId.get(item.id);

      if (!canvas) {
        this.thumbnailRenderPending = true;
        continue;
      }

      const ctx = canvas.getContext("2d");

      if (!ctx) {
        continue;
      }

      try {

        if (item.blank) {

          this.paintBlankCanvas(canvas, ctx, item, scale, false);
          item.thumb = canvas.toDataURL("image/jpeg", quality);
          continue;

        }

        const page = await this.runPdfOutsideAngular(() =>
          pdf.getPage(item.sourceIndex + 1)
        );

        const viewport = page.getViewport({
          scale,
          rotation: item.rotation
        });

        canvas.width = Math.ceil(viewport.width * dpr);
        canvas.height = Math.ceil(viewport.height * dpr);

        canvas.style.width = `${Math.ceil(viewport.width)}px`;
        canvas.style.height = `${Math.ceil(viewport.height)}px`;

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.scale(dpr, dpr);

        const renderTask = page.render({
          canvasContext: ctx,
          viewport
        });
        this.thumbRenderTasks.set(index, renderTask);

        try {
          await this.runPdfOutsideAngular(() => renderTask.promise);
        } catch (err: any) {

          if (err?.name !== "RenderingCancelledException") {
            throw err;
          }

          continue;
        } finally {
          this.thumbRenderTasks.delete(index);
        }

        if (thumbnailEpoch !== this.thumbnailRenderEpoch) return;

        item.thumb = canvas.toDataURL("image/jpeg", quality);

        page.cleanup();

        // Allow the browser to paint before rendering the next page
        await new Promise(resolve => requestAnimationFrame(resolve));

      } catch (err) {

        console.error(
          `Thumbnail render failed for page ${index + 1}`,
          err
        );

      }

    }

    this.refreshView();

  } finally {

    this.renderingThumbs = false;
    if (thumbnailEpoch === this.thumbnailRenderEpoch && this.thumbnailRenderPending) {
      this.queueThumbRender();
    }

  }
}
  private queueActiveRender(): void {
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      void this.renderActivePage();
    }, 120);
  }



  private effectiveHtmlBackgroundScale(): number {
    if (this.isMobileScreen()) return Math.min(1.35, Math.max(1, window.devicePixelRatio * 0.8));
    return this.htmlBackgroundScale;
  }

 

  private safePdfRenderScale(width: number, height: number, requestedScale: number): number {
    // Browser canvases have finite dimensions even on desktop. Keeping every
    // raster path below this ceiling prevents large-format PDFs from failing
    // during image, compression, and visual-rebuild exports.
    const maxPixels = this.isMobileScreen() ? 3_200_000 : 16_000_000;
    const maxSide = this.isMobileScreen() ? 2048 : 8192;
    const pixelScale = Math.sqrt(maxPixels / Math.max(1, width * height));
    const sideScale = maxSide / Math.max(width, height, 1);
    const deviceLimit = this.isMobileScreen() ? 1.35 : requestedScale;
    return Math.max(0.01, Math.min(requestedScale, pixelScale, sideScale, deviceLimit));
  }

/**
   * PREMIUM AMERICAN SAAS BREAKPOINT OVERHAUL
   * Configures absolute viewport constraints and high-performance layout adapters for touch views.
   */
  private configureMobileRendering(): void {
    this.fitZoomForMobile();
    
    // Setup explicit CSS viewport variable to bypass dynamic browser chrome address bar jitter
    const updateViewportHeight = () => {
      const vh = window.innerHeight * 0.01;
      document.documentElement.style.setProperty('--vh', `${vh}px`);
    };
    
    window.addEventListener('resize', updateViewportHeight);
    window.addEventListener('orientationchange', updateViewportHeight);
    updateViewportHeight();
  }

  private isMobileScreen(): boolean {
    return window.innerWidth <= 760;
  }

  private fitZoomForMobile(): void {
    if (!this.isMobileScreen() || !this.pages.length) return;
    
    // Explicit dynamic safety scaling for narrow device widths
    const active = this.activePage;
    if (!active) return;
    
    const availableWidth = window.innerWidth - 32; // Generous 16px lateral padding
    const pageBaseWidth = active.width || 595; // Handle default fallback A4 boundaries
    
    // Compute strict percentage scale matching device width limits
    const safeZoom = Number((availableWidth / pageBaseWidth).toFixed(2));
    this.zoom = Math.min(Math.max(safeZoom, 0.45), 1.25);
    this.changeDetector.markForCheck();
  }
  private releaseCanvasMemory(): void {
    this.activeRenderTask?.cancel();
    this.activeRenderTask = undefined;
    const main = this.mainCanvas?.nativeElement;
    if (main) this.clearCanvas(main);
    for (const item of this.thumbCanvases?.toArray?.() ?? []) {
      this.clearCanvas(item.nativeElement);
    }
  }

  private clearCanvas(canvas: HTMLCanvasElement): void {
    const context = canvas.getContext('2d');
    context?.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = 1;
    canvas.height = 1;
  }

  private paintBlankCanvas(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, page: PageItem, scale: number, applyDisplaySize = true): void {
    canvas.width = Math.max(1, Math.floor(page.width * scale));
    canvas.height = Math.max(1, Math.floor(page.height * scale));
    if (applyDisplaySize) {
      canvas.style.width = `${page.width * this.zoom}px`;
      canvas.style.height = `${page.height * this.zoom}px`;
    }
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
  }

  private createBlankThumb(page: PageItem): string {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return '';
    this.paintBlankCanvas(canvas, context, page, 0.24, false);
    return canvas.toDataURL('image/jpeg', 0.68);
  }

  private runPdfOutsideAngular<T>(work: () => Promise<T>): Promise<T> {
    return this.ngZone.runOutsideAngular(work);
  }

  private refreshView(): void {
    this.ngZone.run(() => this.changeDetector.detectChanges());
  }

private queueThumbRender(): void {
  this.thumbnailRenderPending = true;
  if (this.thumbnailRenderTimer) clearTimeout(this.thumbnailRenderTimer);
  this.thumbnailRenderTimer = setTimeout(() => {
    this.thumbnailRenderTimer = undefined;
    this.renderThumbs(
      this.isMobileScreen() ? 0.12 : 0.24
    );
  }, this.isMobileScreen() ? 520 : 140);
}

  private invalidateThumbnailRenders(): void {
    this.thumbnailRenderEpoch += 1;
    this.thumbnailRenderPending = false;
    if (this.thumbnailRenderTimer) {
      clearTimeout(this.thumbnailRenderTimer);
      this.thumbnailRenderTimer = undefined;
    }
    for (const task of this.thumbRenderTasks.values()) task.cancel?.();
    this.thumbRenderTasks.clear();
  }


  private async openPdfJsDocument(bytes = this.currentBytes): Promise<{ numPages: number; getPage: (pageNumber: number) => Promise<any> }> {
    return this.runPdfOutsideAngular(async () => {
      const runtime = await this.getPdfJsRuntime();
      const loadingTask = runtime.getDocument({
        data: bytes.slice(),
        password: this.openPassword || undefined,
        disableWorker: false,
      } as unknown as Parameters<typeof pdfjsLib.getDocument>[0]);
      loadingTask.onPassword = (updatePassword: (password: string) => void, reason: number) => {
        const password = window.prompt(
          reason === 2 ? 'Incorrect PDF password. Enter it again:' : 'Enter the PDF open password:',
          this.openPassword,
        );
        if (password === null) throw new Error('PDF password required.');
        this.openPassword = password;
        updatePassword(password);
      };
      return loadingTask.promise as Promise<{ numPages: number; getPage: (pageNumber: number) => Promise<any> }>;
    });
  }

  private async openDocxPdfJsDocument(bytes: Uint8Array): Promise<{ numPages: number; getPage: (pageNumber: number) => Promise<any> }> {
    // Use the app's packaged PDF.js and its matching worker. The files in
    // public/old are a separate, mismatched legacy build.
    (pdfjsLib.GlobalWorkerOptions as { workerSrc: string }).workerSrc =  '/old/pdf.worker.min.js';
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const loadingTask = pdfjsLib.getDocument({
      data: copy,
      password: this.openPassword || undefined,
      disableWorker: false,
    } as unknown as Parameters<typeof pdfjsLib.getDocument>[0]);
    loadingTask.onPassword = (updatePassword: (password: string) => void, reason: number) => {
      const password = window.prompt(
        reason === 2 ? 'Incorrect PDF password. Enter it again:' : 'Enter the PDF open password:',
        this.openPassword,
      );
      if (password === null) throw new Error('PDF password required.');
      this.openPassword = password;
      updatePassword(password);
    };
    return loadingTask.promise as Promise<{ numPages: number; getPage: (pageNumber: number) => Promise<any> }>;
  }

  private pdfJsRuntimePromise?: Promise<typeof pdfjsLib>;

  private getPdfJsRuntime(): Promise<typeof pdfjsLib> {
    if (!this.toolboxOnly) return Promise.resolve(pdfjsLib);
    if (!this.pdfJsRuntimePromise) {
      this.pdfJsRuntimePromise = (async () => {
        const moduleUrl = new URL('/old/pdf.min.js', window.location.href).href;
        const runtime = await import(moduleUrl) as typeof pdfjsLib;
        (runtime.GlobalWorkerOptions as { workerSrc: string }).workerSrc = '/old/pdf.worker.min.js';
        return runtime;
      })();
    }
    return this.pdfJsRuntimePromise;
  }

  private async loadSourcePdfDocument(): Promise<PDFDocument> {
    if (this.openPassword && this.isMobileScreen()) {
      throw new Error('Password-protected PDF processing is disabled on mobile to avoid browser memory limits. Use desktop for encrypted PDFs.');
    }
    const bytes = this.openPassword
      ? await this.runQpdf(this.currentBytes, [`--password=${this.openPassword}`, '--decrypt'])
      : this.currentBytes;
    return PDFDocument.load(bytes, { ignoreEncryption: true });
  }

  private async runQpdf(inputBytes: Uint8Array<ArrayBufferLike>, args: string[]): Promise<Uint8Array> {
    if (this.isMobileScreen()) {
      throw new Error('qpdf-wasm operations are disabled on mobile to avoid browser memory limits.');
    }
    if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
      throw new Error('PDF password tools need cross-origin isolation. Restart the dev server so COOP/COEP headers are applied, then reload the page.');
    }
    const init = (await import('qpdf-wasm')).default;
    const wasmBinary = await this.loadQpdfWasm();
    const errors: string[] = [];
    const qpdf = await init({
      wasmBinary,
      locateFile: (path: string) => path.startsWith('qpdf.') ? `/assets/${path}` : path,
      printErr: (message: string) => errors.push(message),
    });
    const inputPath = '/input.pdf';
    const outputPath = '/output.pdf';
    qpdf.FS.writeFile(inputPath, inputBytes);
    const exitCode = qpdf.callMain([...args, inputPath, outputPath]);
    if (exitCode !== 0) {
      throw new Error(errors.at(-1) || 'PDF password operation failed.');
    }
    return qpdf.FS.readFile(outputPath);
  }

  private async loadQpdfWasm(): Promise<Uint8Array> {
    const candidates = ['/assets/qpdf.wasm', 'assets/qpdf.wasm', './assets/qpdf.wasm'];
    const failures: string[] = [];
    for (const path of candidates) {
      try {
        const response = await fetch(path);
        if (response.ok) return new Uint8Array(await response.arrayBuffer());
        failures.push(`${path}: ${response.status}`);
      } catch (error) {
        failures.push(`${path}: ${error instanceof Error ? error.message : 'failed'}`);
      }
    }
    throw new Error(`Could not load PDF password engine. Restart the dev server if assets were just added. ${failures.join(' | ')}`);
  }

  private async createPdfDocument(applyMetadata = false): Promise<PDFDocument> {
    if (!this.currentBytes.length) throw new Error('Load a PDF first.');
    const source = await this.loadSourcePdfDocument();
    const output = await PDFDocument.create();
    for (const page of this.pages) {
      if (page.blank) {
        const blank = output.addPage([page.width, page.height]);
        blank.setRotation(degrees((page.rotation + 360) % 360));
        continue;
      }
      const [copied] = await output.copyPages(source, [page.sourceIndex]);
      copied.setRotation(degrees((copied.getRotation().angle + page.rotation + 360) % 360));
      output.addPage(copied);
    }
    await this.applyOverlays(output);
    if (applyMetadata) this.writeMetadata(output);
    return output;
  }

  private async createHtmlEditedPdf(applyMetadata = true): Promise<PDFDocument> {
    
   // console.log('Mainscreen component initialized.');
    if (!this.currentBytes.length) throw new Error('Load a PDF first.');
    const source = await this.loadSourcePdfDocument();
    const output = await PDFDocument.create();
    output.registerFontkit(fontkit);
for (const page of this.pages) {
  if (page.blank) {
    const blank = output.addPage([page.width, page.height]);
    blank.setRotation(degrees((page.rotation + 360) % 360));
    continue;
  }
  const [copied] = await output.copyPages(source, [page.sourceIndex]);
  // Perform ONLY rotation or minor adjustments on 'copied' here
  copied.setRotation(degrees((copied.getRotation().angle + page.rotation + 360) % 360));
  
  output.addPage(copied); // Only add once!
}

// Ensure these functions operate on the 'output' pages, not re-accessing 'source'
await this.applyHtmlTextEdits(output); 
await this.applyOverlays(output);

    if (applyMetadata) this.writeMetadata(output);
    return output;
  }

  private async createExportPdf(applyMetadata = true): Promise<PDFDocument> {
    const hasHtmlEdits = this.htmlTextItems.some((item) => this.htmlTextChanged(item));
    // Render edited text through the same visual path as the editor so custom
    // web fonts survive Generate PDF instead of falling back to a built-in font.
    if (hasHtmlEdits) return this.createVisualHtmlRebuildPdf();
    return this.createPdfDocument(applyMetadata);
  }

  private async editedPagesContainImages(): Promise<boolean> {
    const editedPages = this.pages.filter((page) =>
      this.htmlTextItems.some((item) => item.pageId === page.id && this.htmlTextChanged(item)),
    );
    if (!editedPages.length) return false;

    const pdf = await this.getPdfDocument();
    const runtime = await this.getPdfJsRuntime();
    const imageOperations = [
      (runtime as any).OPS?.paintImageXObject,
      (runtime as any).OPS?.paintImageMaskXObject,
      (runtime as any).OPS?.paintJpegXObject,
    ].filter((operation): operation is number => typeof operation === 'number');

    for (const pageItem of editedPages) {
      const page = await pdf.getPage(pageItem.sourceIndex + 1);
      const operators = await page.getOperatorList();
      if (operators.fnArray.some((operation: number) => imageOperations.includes(operation))) return true;
    }
    return false;
  }

private async applyHtmlTextEdits(pdf: PDFDocument): Promise<void> {
  const fonts = {
    helvetica: await pdf.embedFont(StandardFonts.Helvetica),
    helveticaBold: await pdf.embedFont(StandardFonts.HelveticaBold),
    helveticaItalic: await pdf.embedFont(StandardFonts.HelveticaOblique),
    helveticaBoldItalic: await pdf.embedFont(StandardFonts.HelveticaBoldOblique),
    times: await pdf.embedFont(StandardFonts.TimesRoman),
    timesBold: await pdf.embedFont(StandardFonts.TimesRomanBold),
    timesItalic: await pdf.embedFont(StandardFonts.TimesRomanItalic),
    timesBoldItalic: await pdf.embedFont(StandardFonts.TimesRomanBoldItalic),
    courier: await pdf.embedFont(StandardFonts.Courier),
    courierBold: await pdf.embedFont(StandardFonts.CourierBold),
    courierItalic: await pdf.embedFont(StandardFonts.CourierOblique),
    courierBoldItalic: await pdf.embedFont(StandardFonts.CourierBoldOblique)
  };

  const pdfPages = pdf.getPages();

  for (const [pageIndex, pageItem] of this.pages.entries()) {
    const page = pdfPages[pageIndex];
    if (!page) continue;

    const { width, height } = page.getSize();
    const scaleX = width / pageItem.width;
    const scaleY = height / pageItem.height;

    const editedItems = this.htmlTextItems.filter(
      (item) => item.pageId === pageItem.id && this.htmlTextChanged(item)
    );

    for (const item of editedItems) {
      const textFont = this.fontForHtmlItem(item, fonts);
      const fontSize = this.effectiveHtmlFontSize(item, scaleX, scaleY);

      // Erase the source text at its original position, then draw the edited
      // fragment at its current canvas position. Using original coordinates
      // for both operations caused moved text to overlap in exported PDFs.
      const originalX = (Number.isFinite(item.originalX) ? item.originalX : item.x) * scaleX;
      const originalTop = (Number.isFinite(item.originalY) ? item.originalY : item.y) * scaleY;
      const originalHeight = Math.max(
        (Number.isFinite(item.originalHeight) ? item.originalHeight : item.height) * scaleY,
        fontSize * 1.2,
      );
      const originalTextWidth = textFont.widthOfTextAtSize(this.pdfSafeText(item.originalText ?? item.text), fontSize);
      const eraseWidth = Math.max(
        (Number.isFinite(item.originalWidth) ? item.originalWidth : item.width) * scaleX,
        originalTextWidth,
      );
      const buffer = 2;
      page.drawRectangle({
        x: originalX - buffer,
        y: height - originalTop - originalHeight - buffer,
        width: eraseWidth + (buffer * 2),
        height: originalHeight + (buffer * 2),
        color: this.hexToRgb(item.eraseColor ?? '#ffffff'),
        opacity: 1,
      });

      const pdfX = (Number.isFinite(item.x) ? item.x : 0) * scaleX;
      const pdfBoxWidth = Math.max(1, (Number.isFinite(item.width) ? item.width : 1) * scaleX);
      const pdfTop = (Number.isFinite(item.y) ? item.y : 0) * scaleY;

      // --- DRAW EDITED TEXT ---
      const lines = item.text.split(/\r?\n/);
      const lineHeight = fontSize * 1.2;

      lines.forEach((line, lineIndex) => {
        const clean = this.pdfSafeText(line || ' ');
        // Canvas text uses a top-left origin; pdf-lib uses a baseline from the
        // bottom-left. This mirrors the HTML editor's baseline placement.
        const y = height - pdfTop - (fontSize * 0.82) - (lineIndex * lineHeight);

        let drawX = pdfX;
        const normalWidth = textFont.widthOfTextAtSize(clean, fontSize);

        if (item.textAlign === 'right') drawX = pdfX + pdfBoxWidth - normalWidth;
        else if (item.textAlign === 'center') drawX = pdfX + (pdfBoxWidth - normalWidth) / 2;

        const targetWidth = Math.max(pdfBoxWidth, normalWidth);

        // Render text
        if (clean.length > 1 && Math.abs(targetWidth - normalWidth) > 1) {
          const extra = (targetWidth - normalWidth) / (clean.length - 1);
          let cursorX = drawX;
          for (const ch of clean) {
            page.drawText(ch, { x: cursorX, y, size: fontSize, font: textFont, color: this.hexToRgb(item.color ?? '#111111') });
            cursorX += textFont.widthOfTextAtSize(ch, fontSize) + extra;
          }
        } else {
          page.drawText(clean, { x: drawX, y, size: fontSize, font: textFont, color: this.hexToRgb(item.color ?? '#111111') });
        }

        if (item.textDecoration === 'underline') {
          page.drawLine({
            start: { x: drawX, y: y - 1 },
            end: { x: drawX + targetWidth, y: y - 1 },
            thickness: Math.max(0.5, fontSize * 0.05),
            color: this.hexToRgb(item.color ?? '#0000ee')
          });
        }
      });
    }
  }
}
  htmlTextChanged(item: HtmlTextItem): boolean {
    return item.text !== item.originalText
      || item.x !== item.originalX
      || item.y !== item.originalY
      || item.width !== item.originalWidth
      || item.height !== item.originalHeight
      || Math.abs(item.size - item.originalSize) > 0.2
      || (item.color ?? '#111111').toLowerCase() !== (item.originalColor ?? '#111111').toLowerCase()
      || (item.fontFamily ?? 'Arial, Helvetica, sans-serif').toLowerCase()
        !== (item.originalFontFamily ?? 'Arial, Helvetica, sans-serif').toLowerCase()
      || (item.fontWeight ?? '400') !== (item.originalFontWeight ?? '400')
      || (item.fontStyle ?? 'normal') !== (item.originalFontStyle ?? 'normal');
  }

  private effectiveHtmlFontSize(item: HtmlTextItem, scaleX: number, scaleY: number): number {
    const baseSize = Math.max(6, item.size || item.height || 12);
    const scaled = baseSize * Math.min(scaleX, scaleY) * 1.02;
    return Math.max(6, Math.min(48, scaled));
  }

  private fontForHtmlItem(item: HtmlTextItem, fonts: Record<string, PDFFont>): PDFFont {
    const family = (item.fontFamily ?? '').toLowerCase();
   // console.log('Determining font for item:', { family, weight: item.fontWeight, style: item.fontStyle });
    const bold = Number(item.fontWeight) >= 600 || item.fontWeight === 'bold';
    const italic = item.fontStyle === 'italic';
    const prefix = family.includes('courier') || family.includes('mono')
      ? 'courier'
      : family.includes('times') || family.includes('serif') || family.includes('georgia')
        ? 'times'
        : 'helvetica';
    if (bold && italic) return fonts[`${prefix}BoldItalic`];
    if (bold) return fonts[`${prefix}Bold`];
    if (italic) return fonts[`${prefix}Italic`];
    return fonts[prefix];
  }

  private async applyOverlays(pdf: PDFDocument): Promise<void> {
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
    const italic = await pdf.embedFont(StandardFonts.HelveticaOblique);
    const boldItalic = await pdf.embedFont(StandardFonts.HelveticaBoldOblique);
    const pdfPages = pdf.getPages();
    for (const [pageIndex, pageItem] of this.pages.entries()) {
      const page = pdfPages[pageIndex];
      const { width, height } = page.getSize();
      const scaleX = width / pageItem.width;
      const scaleY = height / pageItem.height;
      for (const overlay of this.overlays.filter((item) => item.pageId === pageItem.id)) {
        const x = overlay.x * scaleX;
        const y = height - (overlay.y + overlay.height) * scaleY;
        if (overlay.kind === 'image' && overlay.imageData) {
          const imageData = await this.croppedImageDataUrl(overlay);
          const imageBytes = await fetch(imageData).then((response) => response.arrayBuffer());
          const image = overlay.imageType === 'png' ? await pdf.embedPng(imageBytes) : await pdf.embedJpg(imageBytes);
          page.drawImage(image, { x, y, width: overlay.width * scaleX, height: overlay.height * scaleY, opacity: overlay.opacity });
        } else if (overlay.kind === 'rectangle' || overlay.kind === 'highlight' || overlay.kind === 'ellipse' || overlay.kind === 'line') {
          if (overlay.kind === 'line') {
            page.drawLine({ start: { x, y: y + overlay.height * scaleY / 2 }, end: { x: x + overlay.width * scaleX, y: y + overlay.height * scaleY / 2 }, thickness: Math.max(1, overlay.height * scaleY), color: this.hexToRgb(overlay.color), opacity: overlay.opacity });
          } else if (overlay.kind === 'ellipse') {
            page.drawEllipse({
              x: x + overlay.width * scaleX / 2,
              y: y + overlay.height * scaleY / 2,
              xScale: overlay.width * scaleX / 2,
              yScale: overlay.height * scaleY / 2,
              color: overlay.fillEnabled ? this.hexToRgb(overlay.fillColor ?? overlay.color) : undefined,
              borderColor: this.hexToRgb(overlay.borderColor ?? overlay.color),
              borderWidth: Math.max(0, overlay.borderWidth ?? 2),
              opacity: overlay.opacity,
              borderOpacity: overlay.opacity,
            });
          } else if (overlay.kind === 'rectangle') {
            page.drawRectangle({
              x,
              y,
              width: overlay.width * scaleX,
              height: overlay.height * scaleY,
              color: overlay.fillEnabled ? this.hexToRgb(overlay.fillColor ?? overlay.color) : undefined,
              borderColor: this.hexToRgb(overlay.borderColor ?? overlay.color),
              borderWidth: Math.max(0, overlay.borderWidth ?? 2),
              opacity: overlay.opacity,
              borderOpacity: overlay.opacity,
            });
          } else {
            page.drawRectangle({ x, y, width: overlay.width * scaleX, height: overlay.height * scaleY, color: rgb(1, 0.88, 0.18), opacity: overlay.opacity });
          }
        } else {
          const isBold = overlay.kind === 'signature' || Number(overlay.fontWeight) >= 600 || overlay.fontWeight === 'bold';
          const isItalic = overlay.fontStyle === 'italic';
          const textFont = isBold && isItalic ? boldItalic : isBold ? bold : isItalic ? italic : font;
          page.drawText(this.pdfSafeText(overlay.text), { x, y: y + 8, size: overlay.size, font: textFont, color: this.hexToRgb(overlay.color), opacity: overlay.opacity });
        }
      }
    }
  }

  private pdfSafeText(value: string): string {
    // Keep Unicode intact: PDF standard fonts cannot encode Devanagari or other
    // scripts, but embedded Unicode fonts can. Callers that use standard fonts
    // still sanitize their content through the existing fallback below.
    // Preserve Unicode for embedded-font export paths and for Hindi/Devanagari.
    if (/[\u0900-\u097f]/.test(value)) return value;
    // Standard PDF fonts use WinAnsi. PDF text extraction can surface
    // Wingdings/private-use glyphs (notably U+F0B7 for a bullet), which
    // pdf-lib cannot encode and would otherwise abort the whole export.
    const winAnsiSymbols = new Set([
      '€', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', 'Ž',
      '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', 'ž', 'Ÿ',
    ]);
    return Array.from(value, (character) => {
      if (character === '\uf0b7' || character === '◦' || character === '▪') return '•';
      const codePoint = character.codePointAt(0) ?? 0;
      if ((codePoint >= 0x20 && codePoint <= 0x7e)
        || (codePoint >= 0xa0 && codePoint <= 0xff)
        || winAnsiSymbols.has(character)) return character;

      // Retain common accented text when it has a simple Latin equivalent;
      // replace truly unsupported scripts/icons rather than failing export.
      const asciiFallback = character.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      if (asciiFallback.length === 1 && /^[\x20-\x7e]$/.test(asciiFallback)) return asciiFallback;
      return '?';
    }).join('');
  }

  private writeMetadata(pdf: PDFDocument): void {
    pdf.setTitle(this.title || this.fileName);
    pdf.setAuthor(this.author || 'TheConvertor');
    pdf.setSubject(this.subject);
    pdf.setKeywords(this.keywords.split(',').map((item) => item.trim()).filter(Boolean));
    pdf.setProducer('TheConvertor browser PDF workbench');
    pdf.setCreator('TheConvertor');
    pdf.setModificationDate(new Date());
  }

  private async generateBookmarks(): Promise<void> {
    const pdf = await this.openPdfJsDocument();
    const bookmarks: { title: string; page: number }[] = [];
    for (let index = 1; index <= pdf.numPages; index += 1) {
      const page = await pdf.getPage(index);
      const content = await page.getTextContent();
      const title = (content.items as unknown[])
        .filter((item): item is PdfTextItemLike => this.textConverter.isPdfTextItem(item))
        .map((item) => item.str.trim())
        .find((text) => text.length >= 4 && text.length <= 90) ?? `Page ${index}`;
      bookmarks.push({ title, page: index });
    }
    const text = bookmarks.map((bookmark) => `${bookmark.page}. ${bookmark.title}`).join('\n');
    this.downloadBlob(text, 'pdf-bookmarks.txt', 'text/plain');
    this.status = `${bookmarks.length} bookmark title(s) generated.`;
  }

  private async exportText(): Promise<void> {
    const pages = await this.structuredTextPages();
    const text = pages
      .map((page) => [`Page ${page.page}`, ...page.rows.map((row) => row.cells.map((cell) => cell.text).join('\t'))].join('\n'))
      .join('\n\n');
    this.downloadBlob(text, 'converted.txt', 'text/plain;charset=utf-8');
    this.status = 'Text exported.';
  }

  private async exportDoc(): Promise<void> {
    const pages = await this.structuredTextPages();
    const body = pages.map((page) => `
      <h2>Page ${page.page}</h2>
      ${page.rows.map((row) => `<p>${row.cells.map((cell) => this.escapeHtml(cell.text)).join(' ')}</p>`).join('')}
    `).join('<br style="page-break-before:always">');
    const html = `<!doctype html>
      <html><head><meta charset="utf-8"><title>${this.escapeHtml(this.title || this.fileName)}</title>
      <style>body{font-family:Arial,sans-serif;font-size:11pt;line-height:1.35}h2{font-size:13pt}p{margin:0 0 6pt}</style>
      </head><body>${body}</body></html>`;
    this.downloadBlob(html, 'converted.doc', 'application/msword;charset=utf-8');
    this.status = 'Word-compatible DOC exported.';
  }

  private async exportHtml(layeredPdfBytes?: Uint8Array): Promise<void> {
    this.status = 'Preparing HTML page previews...';
    const sourceBytes = layeredPdfBytes?.length ? layeredPdfBytes : this.currentBytes;
    const pdf = await this.openDocxPdfJsDocument(sourceBytes);
    const pages: any[] = [];
    const pageMarkup: string[] = [];
    for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex++) {
      const pdfPage = await pdf.getPage(pageIndex + 1);
      const content = await pdfPage.getTextContent();
      const items = (content.items as unknown[]).filter((item): item is PdfTextItemLike & { fontName?: string } =>
        this.textConverter.isPdfTextItem(item) && Boolean(item.str?.trim()));
      const rawText = items.map(item => item.str).join(' ');
      const brokenTextMap = this.isCorruptPdfText(rawText);
      const viewportAtOne = pdfPage.getViewport({ scale: 1 });
      const rows = this.docxRowsFromPdfTextItems(items, content.styles || {}, viewportAtOne.width);
      const page = {
        page: pageIndex + 1,
        rows,
        warning: brokenTextMap ? 'The PDF preview shows the original page; its editable Hindi text has a broken character map.' : undefined,
        pageWidthTwips: Math.round(viewportAtOne.width * 20),
        pageHeightTwips: Math.round(viewportAtOne.height * 20),
      };
      pages.push(page);
      const dimensions = this.pages[pageIndex];
      const width = Math.max(1, Number(page.pageWidthTwips ? page.pageWidthTwips / 20 : dimensions?.width) || 612);
      const height = Math.max(1, Number(page.pageHeightTwips ? page.pageHeightTwips / 20 : dimensions?.height) || 792);
      let pageImage = '';
      try {
        const sourcePageIndex = layeredPdfBytes?.length ? pageIndex : (dimensions?.sourceIndex ?? pageIndex);
        const pdfPageNumber = Math.max(1, Math.min(pdf.numPages, sourcePageIndex + 1));
        const previewPage = await pdf.getPage(pdfPageNumber);
        const renderScale = 1.35;
        const viewport = previewPage.getViewport({ scale: renderScale, rotation: dimensions?.rotation ?? previewPage.rotate });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext('2d');
        if (context) {
          await previewPage.render({ canvasContext: context, viewport }).promise;
          pageImage = canvas.toDataURL('image/jpeg', 0.82);
        }
        canvas.width = 1; canvas.height = 1;
      } catch (error) {
        console.warn(`Could not render HTML preview for page ${page.page}`, error);
      }
      const textRows = (page.rows as any[]).map((row: any, rowIndex: number) => ({ ...row, originalIndex: rowIndex }));
      const detectedTables = this.findDocxTableBlocks(textRows);
      const tableAt = new Map(detectedTables.map(table => [table.start, table]));
      const editableBlocks: string[] = [];
      for (let rowIndex = 0; rowIndex < textRows.length;) {
        const table = tableAt.get(rowIndex);
        if (table) {
          const tableRows = table.rows.map((tableRow: any) => {
            const grouped = table.columns.map(() => [] as any[]);
            for (const cell of tableRow.cells) {
              let nearest = 0; let distance = Infinity;
              table.columns.forEach((anchor: number, column: number) => {
                const nextDistance = Math.abs(cell.x - anchor);
                if (nextDistance < distance) { distance = nextDistance; nearest = column; }
              });
              if (distance <= 24) grouped[nearest].push(cell);
            }
            return `<tr>${grouped.map(cells => `<td>${cells.map(cell => this.htmlTextCell(cell)).join('')}</td>`).join('')}</tr>`;
          }).join('');
          editableBlocks.push(`<table><tbody>${tableRows}</tbody></table>`);
          rowIndex = table.end + 1;
          continue;
        }
        const row = textRows[rowIndex++];
        editableBlocks.push(`<p>${row.cells.map((cell: any) => this.htmlTextCell(cell)).join(' ')}</p>`);
      }
      const preview = pageImage
        ? `<img class="page-preview" src="${pageImage}" alt="Rendered view of PDF page ${page.page}">`
        : '<div class="page-preview-unavailable">Page preview unavailable</div>';
      const pageWarning = page.warning;
      const warning = pageWarning ? `<p class="page-warning">${this.escapeHtml(pageWarning)}</p>` : '';
      pageMarkup.push(`<section class="pdf-page" aria-label="Page ${page.page}" style="width:${width}px;height:${height}px">${preview}</section>
<details><summary>Edit extracted content for page ${page.page}</summary><article class="editable-content" contenteditable="true">${warning}${editableBlocks.join('\n') || '<p>No text could be extracted from this page.</p>'}</article></details>`);
    }
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${this.escapeHtml(this.title || this.fileName || 'PDF export')}</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:24px;background:#eef1f5;color:#111;font-family:Arial,sans-serif}
.pdf-page{position:relative;margin:0 auto 12px;background:#fff;box-shadow:0 2px 14px #0002;overflow:hidden;page-break-after:always}
.page-preview{display:block;width:100%;height:100%;object-fit:fill}.page-preview-unavailable{padding:20px;color:#6b7280}
details{max-width:900px;margin:0 auto 28px;background:#fff;border:1px solid #d5dbe5;border-radius:8px}summary{padding:12px 16px;cursor:pointer;font-weight:600}
.editable-content{padding:12px 20px 20px;min-height:48px;outline-color:#3875db}.editable-content p{margin:5px 0;line-height:1.35;white-space:pre-wrap}.editable-content table{width:100%;border-collapse:collapse;margin:10px 0 16px;table-layout:auto}.editable-content td{border:1px solid #aeb8c6;padding:5px 8px;vertical-align:top}.page-warning{padding:8px 10px;background:#fff7ed;color:#9a3412;border-radius:4px}
@media print{body{padding:0;background:#fff}.pdf-page{margin:0;box-shadow:none;break-after:page}details{break-after:page}}
</style></head><body>${pageMarkup.join('\n')}</body></html>`;
    this.downloadBlob(html, 'converted.html', 'text/html;charset=utf-8');
    const brokenPages = pages.filter(page => page.warning).map(page => page.page);
    this.status = brokenPages.length
      ? `HTML exported. The visual previews are intact; editable text may be incorrect on page${brokenPages.length > 1 ? 's' : ''} ${brokenPages.join(', ')}.`
      : 'HTML exported with full-page previews and editable extracted text and tables.';
  }

  private htmlTextCell(cell: any): string {
    const fontFamily = String(cell.fontFamily || 'Arial').replace(/[^a-zA-Z0-9 ,_'"-]/g, '').slice(0, 120) || 'Arial';
    const color = /^#[0-9a-f]{3,8}$/i.test(cell.color) ? cell.color : '#000000';
    const fontSize = Number.isFinite(cell.fontSize) ? Math.max(4, Math.min(96, cell.fontSize)) : 11;
    const style = `font-family:'${fontFamily.replace(/'/g, "\\'")}';font-size:${fontSize}px;color:${color};font-weight:${cell.bold ? '700' : '400'};font-style:${cell.italic ? 'italic' : 'normal'};${cell.underline ? 'text-decoration:underline' : ''}`;
    return `<span style="${style}">${this.escapeHtml(cell.text)}</span>`;
  }

  // private async exportDocx(): Promise<void> {
  //   const pages = await this.structuredTextPages();
  //   const paragraphs = pages.flatMap((page, index) => [
  //     this.docxParagraph(`Page ${page.page}`, index > 0),
  //     ...page.rows.map((row) => this.docxParagraph(row.cells.map((cell) => cell.text).join(' '))),
  //   ]).join('');
  //   const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
  //     <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  //       <w:body>${paragraphs}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/></w:sectPr></w:body>
  //     </w:document>`;
  //   const files = [
  //     { name: '[Content_Types].xml', data: this.utf8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) },
  //     { name: '_rels/.rels', data: this.utf8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`) },
  //     { name: 'word/document.xml', data: this.utf8(documentXml) },
  //   ];
  //   this.downloadBlob(this.createZip(files), 'converted.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  //   this.status = 'DOCX exported.';
  // }
private async exportDocx(layeredPdfBytes?: Uint8Array): Promise<void> {
  try {
    this.status = 'Extracting editable text and tables for Word...';
    let pdfBytes = layeredPdfBytes;
    if (!pdfBytes?.length) {
      const editedPdf = await this.createExportPdf(true);
      const saved = await editedPdf.save();
      pdfBytes = new Uint8Array(saved.length);
      pdfBytes.set(saved);
    }
    const pages = await this.docxPagesFromPdfJsText(pdfBytes);
    if (!pages.some((page: any) => page.rows.some((row: any) => row.cells.some((cell: any) => cell.text?.trim())))) {
      throw new Error('No editable text could be recovered. Scanned PDFs and PDFs with broken Hindi character maps require OCR language data; connect to the internet and try again.');
    }
    const sections: any[] = [];
    for (const page of pages) {
      const children: any[] = [];
      const tables = this.findDocxTableBlocks(page.rows);
      const tableAt = new Map(tables.map(table => [table.start, table]));
      for (let rowIndex = 0; rowIndex < page.rows.length;) {
        const tableBlock = tableAt.get(rowIndex);
        if (tableBlock) {
          children.push(this.createDocxTable(tableBlock.rows, tableBlock.columns));
          rowIndex = tableBlock.end + 1;
          continue;
        }
        const row = page.rows[rowIndex];
        const runs = row.cells.flatMap((cell: any, index: number) => [
          ...(index ? [new TextRun({ text: '\t' })] : []),
          ...this.createDocxTextRuns(cell),
        ]);
        const followingRow = page.rows[rowIndex + 1];
        const pageTop = rowIndex === 0 ? Math.max(0, page.pageHeightTwips - Math.round((row.y + (row.fontSize || 11)) * 20)) : 0;
        const verticalGap = followingRow
          ? Math.max(0, Math.round((Math.abs(row.y - followingRow.y) - (row.fontSize || 11) * 1.2) * 20))
          : 80;
        const alignment = row.align === 'center' ? AlignmentType.CENTER : row.align === 'right' ? AlignmentType.RIGHT : AlignmentType.LEFT;
        children.push(new Paragraph({ alignment, spacing: { before: pageTop, after: verticalGap }, indent: row.align === 'left' ? { left: Math.max(0, Math.round((row.x || 0) * 20)) } : undefined, children: runs.length ? runs : [new TextRun({ text: '' })] }));
        rowIndex++;
      }
      sections.push({
        properties: {
            page: {
            size: { width: page.pageWidthTwips, height: page.pageHeightTwips },
            margin: { top: 0, right: 0, bottom: 0, left: 0 },
          },
        },
        children: children.length ? children : [new Paragraph({ children: [new TextRun({ text: '' })] })],
      });
    }
    const doc = new Document({
      creator: 'TheConvertor',
      title: this.title || this.fileName || 'Converted PDF',
      description: 'Editable text and table export generated by TheConvertor',
      styles: { default: { document: { run: { font: 'Calibri', size: 22 } } } },
      sections,
    });
    const blob = await Packer.toBlob(doc);
    this.downloadBlob(blob, 'converted.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    const skippedPages = pages.filter((page: any) => page.warning).map((page: any) => page.page);
    this.status = skippedPages.length
      ? `Word file created, but page${skippedPages.length > 1 ? 's' : ''} ${skippedPages.join(', ')} could not be recovered.`
      : 'Word file created with editable text and detected tables.';
  } catch (error) {
    console.error(error);
    this.status = error instanceof Error ? error.message : 'DOCX export failed.';
  }
}

private async docxPagesFromPdfJsText(bytes: Uint8Array): Promise<any[]> {
  const pdf = await this.openDocxPdfJsDocument(bytes);
  const pages: any[] = [];
  this.docxOcrWorker = undefined;
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const items = (content.items as unknown[]).filter((item): item is PdfTextItemLike & { fontName?: string } =>
      this.textConverter.isPdfTextItem(item) && Boolean(item.str?.trim()));
    const rawText = items.map(item => item.str).join(' ');
    const suspiciousCount = items.filter(item => this.isCorruptPdfText(item.str)).length;
    const corrupted = items.length > 0 && (suspiciousCount / items.length >= 0.025 || this.isCorruptPdfText(rawText));
    const requiresOcr = !items.length || corrupted;
    let rows = requiresOcr ? await this.ocrPdfPageForDocx(page) : [];
    if (!rows.length && !requiresOcr) rows = this.docxRowsFromPdfTextItems(items, content.styles || {}, page.getViewport({ scale: 1 }).width);
    if (!rows.length) {
      // Some PDFs expose text items but omit usable transforms or glyph data.
      // A second pass through OCR recovers these cases instead of silently
      // producing an empty page in the Word document.
      rows = await this.ocrPdfPageForDocx(page);
    }
    const warning = !rows.length
      ? `Text and OCR could not be recovered on page ${pageNumber}.`
      : undefined;
    if (warning && this.docxOcrWorker) {
      const failedWorker = this.docxOcrWorker as Awaited<ReturnType<typeof createWorker>> | undefined;
      this.docxOcrWorker = undefined;
      if (failedWorker) await failedWorker.terminate();
    }
    const viewport = page.getViewport({ scale: 1 });
    pages.push({ page: pageNumber, rows, warning, pageWidthTwips: Math.round(viewport.width * 20), pageHeightTwips: Math.round(viewport.height * 20) });
    this.status = `Reading PDF text… ${pageNumber}/${pdf.numPages}`;
  }
  const ocrWorker = this.docxOcrWorker as Awaited<ReturnType<typeof createWorker>> | undefined;
  if (ocrWorker) {
    await ocrWorker.terminate();
    this.docxOcrWorker = undefined;
  }
  return pages;
}

private isCorruptPdfText(text: string): boolean {
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD\uFFFE\uFFFF]/.test(text)
    || /[\u0900-\u097F][A-Za-z%*`$][\u0900-\u097F]/.test(text);
}

private docxRowsFromPdfTextItems(items: Array<PdfTextItemLike & { fontName?: string }>, styles: Record<string, any>, pageWidth: number): any[] {
  const positioned = items.map(item => ({
    item, x: item.transform[4] || 0, y: item.transform[5] || 0,
    size: Math.max(6, Math.hypot(item.transform[0] || 0, item.transform[1] || 0)),
  })).filter(entry => entry.item.str.trim());
  const unique = positioned.filter((entry, index) => !positioned.slice(0, index).some(previous =>
    previous.item.str === entry.item.str && Math.abs(previous.x - entry.x) <= 0.8 && Math.abs(previous.y - entry.y) <= 0.8));
  unique.sort((a, b) => Math.abs(a.y - b.y) > Math.max(a.size, b.size) * 0.42 ? b.y - a.y : a.x - b.x);

  const lines: typeof unique[] = [];
  for (const entry of unique) {
    let line = lines.find(candidate => Math.abs(candidate[0].y - entry.y) <= Math.max(2, Math.min(candidate[0].size, entry.size) * 0.42));
    if (!line) { line = []; lines.push(line); }
    line.push(entry);
  }
  return lines.map(line => {
    line.sort((a, b) => a.x - b.x);
    const cells: any[] = [];
    let current: any;
    let previous: typeof line[number] | undefined;
    for (const entry of line) {
      const text = entry.item.str.replace(/[\r\n]+/g, ' ');
      const gap = previous ? entry.x - (previous.x + previous.item.width) : 0;
      const pdfFontName = entry.item.fontName || '';
      const style = styles[pdfFontName] || {};
      const family = /[\u0900-\u097f]/.test(text) ? 'Noto Sans Devanagari' : style.fontFamily || pdfFontName.replace(/^[A-Z]{6}\+/, '') || 'Arial';
      const fragment = {
        text,
        fontFamily: family,
        fontSize: entry.size,
        color: '#000000',
        bold: /bold|black|heavy|demi|semi/i.test(pdfFontName),
        italic: /italic|oblique/i.test(pdfFontName),
        underline: false,
      };
      if (!current || gap > Math.max(22, entry.size * 2.4)) {
        current = {
          x: entry.x, y: entry.y, text, width: entry.item.width, height: entry.item.height || entry.size,
          fontFamily: family, fontSize: entry.size, color: '#000000', bold: fragment.bold,
          italic: fragment.italic, underline: false, fragments: [fragment],
        };
        cells.push(current);
      } else {
        const needsSpace = /\s$/.test(current.text) || /^\s/.test(text) || gap > Math.max(1, entry.size * 0.16);
        const normalizedText = `${needsSpace && !/\s$/.test(current.text) ? ' ' : ''}${text.trimStart()}`;
        current.text += normalizedText;
        current.fragments.push({ ...fragment, text: normalizedText });
        current.width = Math.max(current.width, entry.x + entry.item.width - current.x);
      }
      previous = entry;
    }
    const minX = Math.min(...line.map(entry => entry.x));
    const maxX = Math.max(...line.map(entry => entry.x + entry.item.width));
    const centerOffset = Math.abs((minX + maxX) / 2 - pageWidth / 2);
    const rightGap = pageWidth - maxX;
    const align = centerOffset <= pageWidth * 0.035 ? 'center' : rightGap < pageWidth * 0.08 && minX > pageWidth * 0.35 ? 'right' : 'left';
    return { y: line[0]?.y || 0, x: minX, fontSize: Math.max(...line.map(entry => entry.size)), align, cells: cells.filter(cell => cell.text.trim()) };
  }).filter(row => row.cells.length);
}

private async ocrPdfPageForDocx(page: any): Promise<any[]> {
  try {
    this.docxOcrWorker ??= await createWorker('eng+hin', 1, { logger: () => undefined });
    const viewport = page.getViewport({ scale: 2.5 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return [];
    await page.render({ canvasContext: context, viewport }).promise;
    const { data } = await this.docxOcrWorker.recognize(canvas);
    const lines = (data.blocks || []).flatMap(block => block.paragraphs.flatMap(paragraph => paragraph.lines));
    const scale = 2.5;
    return lines.filter(line => line.text?.trim() && line.confidence >= 25).map(line => {
      const fontSize = Math.max(8, (line.bbox.y1 - line.bbox.y0) / scale);
      const cells: any[] = [];
      let previousEnd = 0;
      for (const word of line.words.filter(word => word.text.trim() && word.confidence >= 20).sort((a, b) => a.bbox.x0 - b.bbox.x0)) {
        const x = word.bbox.x0 / scale;
        const width = (word.bbox.x1 - word.bbox.x0) / scale;
        const gap = cells.length ? x - previousEnd : 0;
        if (!cells.length || gap > Math.max(22, fontSize * 2.4)) {
          cells.push({ x, y: line.bbox.y0 / scale, width, height: fontSize, text: word.text,
            fontFamily: 'Nirmala UI', fontSize, color: '#000000', bold: false, italic: false, underline: false });
        } else {
          const cell = cells[cells.length - 1];
          cell.text += ` ${word.text}`;
          cell.width = x + width - cell.x;
        }
        previousEnd = x + width;
      }
      return { y: line.bbox.y0 / scale, x: Math.min(...cells.map(cell => cell.x)), fontSize, align: 'left', cells };
    }).filter(row => row.cells.length);
  } catch (error) {
    console.warn('Hindi OCR could not process a damaged PDF text page', error);
    return [];
  }
}

private createDocxTextRun(cell: any): TextRun {
  const family = String(cell.fontFamily || 'Calibri').replace(/-[A-Za-z]+$/, '');
  const rawColor = String(cell.color || '#000000');
  const color = /^[0-9a-f]{6}$/i.test(rawColor.replace('#', '')) ? rawColor.replace('#', '').toUpperCase() : '000000';
  const fonts = { ascii: family, hAnsi: family, eastAsia: family, cs: family };
  return new TextRun({
    text: cell.text || '', font: fonts, size: Math.max(10, Math.round((cell.fontSize || 11) * 2)),
    bold: Boolean(cell.bold), boldComplexScript: Boolean(cell.bold),
    italics: Boolean(cell.italic), italicsComplexScript: Boolean(cell.italic),
    underline: cell.underline ? { type: UnderlineType.SINGLE } : undefined, color,
  });
}

private createDocxTextRuns(cell: any): TextRun[] {
  const fragments = Array.isArray(cell.fragments) && cell.fragments.length ? cell.fragments : [cell];
  return fragments.map((fragment: any) => this.createDocxTextRun(fragment));
}

private findDocxTableBlocks(rows: any[]): Array<{ start: number; end: number; rows: any[]; columns: number[] }> {
  const blocks: Array<{ start: number; end: number; rows: any[]; columns: number[] }> = [];
  let index = 0;
  while (index < rows.length) {
    if ((rows[index]?.cells?.length ?? 0) < 2) { index++; continue; }
    let end = index;
    const group = [rows[index]];
    while (end + 1 < rows.length && (rows[end + 1]?.cells?.length ?? 0) >= 2) {
      const previous = rows[end], next = rows[end + 1];
      const fontSize = Math.max(8, ...previous.cells.map((cell: any) => cell.fontSize || 10));
      if (Math.abs(next.y - previous.y) > fontSize * 3.2) break;
      group.push(next); end++;
    }
    if (group.length >= 2) {
      const positions = group.flatMap(row => row.cells.map((cell: any) => cell.x)).sort((a: number, b: number) => a - b);
      const anchors: number[] = [];
      for (const x of positions) {
        const last = anchors[anchors.length - 1];
        if (last === undefined || Math.abs(x - last) > 14) anchors.push(x);
        else anchors[anchors.length - 1] = (last + x) / 2;
      }
      const repeatedColumns = anchors.filter(anchor => group.filter(row => row.cells.some((cell: any) => Math.abs(cell.x - anchor) <= 18)).length >= 2);
      const alignedRows = group.filter(row => new Set(row.cells.map((cell: any) => {
        let closest = 0; let distance = Infinity;
        repeatedColumns.forEach((anchor, column) => { const nextDistance = Math.abs(cell.x - anchor); if (nextDistance < distance) { distance = nextDistance; closest = column; } });
        return distance <= 18 ? closest : -1;
      }).filter((column: number) => column >= 0)).size >= 2);
      if (repeatedColumns.length >= 2 && alignedRows.length >= 2 && repeatedColumns[1] - repeatedColumns[0] >= 36) {
        blocks.push({ start: index, end, rows: group, columns: repeatedColumns });
        index = end + 1;
        continue;
      }
    }
    index++;
  }
  return blocks;
}

private createDocxTable(rows: any[], columns: number[]): Table {
  const tableRows = rows.map(row => {
    const grouped = columns.map(() => [] as any[]);
    for (const cell of row.cells) {
      let columnIndex = 0; let distance = Infinity;
      columns.forEach((x, index) => { const next = Math.abs(cell.x - x); if (next < distance) { distance = next; columnIndex = index; } });
      if (distance <= 20) grouped[columnIndex].push(cell);
    }
    return new TableRow({ children: grouped.map(cells => new TableCell({
      margins: { top: 60, bottom: 60, left: 90, right: 90 },
      children: [new Paragraph({ spacing: { after: 40 }, children: cells.length ? cells.flatMap(cell => this.createDocxTextRuns(cell)) : [new TextRun({ text: '' })] })],
    })) });
  });
  const columnWidth = Math.floor(10_800 / columns.length);
  return new Table({
    rows: tableRows,
    width: { size: 100, type: WidthType.PERCENTAGE },
    columnWidths: columns.map((_, index) => index === columns.length - 1 ? 10_800 - columnWidth * (columns.length - 1) : columnWidth),
    layout: TableLayoutType.FIXED,
    borders: {
      top: { style: BorderStyle.SINGLE, size: 3, color: 'C7D0DE' },
      bottom: { style: BorderStyle.SINGLE, size: 3, color: 'C7D0DE' },
      left: { style: BorderStyle.SINGLE, size: 3, color: 'C7D0DE' },
      right: { style: BorderStyle.SINGLE, size: 3, color: 'C7D0DE' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: 'D8DEE8' },
      insideVertical: { style: BorderStyle.SINGLE, size: 2, color: 'D8DEE8' },
    },
  });
}

  private async exportExcel(): Promise<void> {
    const pages = await this.structuredTextPages();
    const sheets = pages.map((page) => `
      <h2>Page ${page.page}</h2>
      <table>
        ${page.rows.map((row) => `<tr>${row.cells.map((cell) => `<td>${this.escapeHtml(cell.text)}</td>`).join('')}</tr>`).join('')}
      </table>
    `).join('<br>');
    const html = `<!doctype html>
      <html><head><meta charset="utf-8"><style>
        body{font-family:Arial,sans-serif;font-size:10pt}
        table{border-collapse:collapse;margin-bottom:18px}
        td{border:1px solid #999;padding:4px 8px;vertical-align:top;mso-number-format:"\\@";}
        h2{font-size:12pt}
      </style></head><body>${sheets}</body></html>`;
    this.downloadBlob(html, 'converted.xls', 'application/vnd.ms-excel;charset=utf-8');
    this.status = 'Excel-compatible XLS exported.';
  }

  private async downloadPdf(applyMetadata: boolean, name: string, forceMetadata = false): Promise<void> {
    // A regular export of an unchanged document should not be decoded and
    // rewritten. Re-serializing large-format pages can exhaust browser memory,
    // while the original byte stream is already a valid PDF to download.
    if (!forceMetadata && !this.pdfPassword.trim() && this.canDownloadOriginalPdf()) {
      this.downloadBlob(this.currentBytes, name, 'application/pdf');
      this.status = `${name} exported.`;
      return;
    }
    const pdf = await this.createExportPdf(applyMetadata || forceMetadata);
    const bytes = await pdf.save({ useObjectStreams: true, addDefaultPage: false });
    const protectedBytes = await this.protectPdfBytes(new Uint8Array(bytes));
    this.downloadBlob(protectedBytes, name, 'application/pdf');
    this.status = this.pdfPassword.trim()
      ? `${name} exported with password protection.`
      : `${name} exported.`;
  }

  private canDownloadOriginalPdf(): boolean {
    return this.currentBytes.length > 0
      && this.pages.length === this.sourcePageCount
      && this.overlays.length === 0
      && !this.htmlTextItems.some((item) => this.htmlTextChanged(item))
      && this.pages.every((page, index) => !page.blank && page.sourceIndex === index && page.rotation === 0);
  }

  private async downloadEncryptedPdf(): Promise<void> {
    const userPassword = this.pdfPassword.trim();
    if (!userPassword) throw new Error('Enter a PDF password first.');
    const pdf = await this.createExportPdf(true);
    const bytes = await pdf.save({ useObjectStreams: true, addDefaultPage: false });
    const encrypted = await this.protectPdfBytes(new Uint8Array(bytes), true);
    this.downloadBlob(encrypted, 'password-protected.pdf', 'application/pdf');
    this.status = 'Password-protected PDF exported.';
  }

  private async protectPdfBytes(bytes: Uint8Array, requirePassword = false): Promise<Uint8Array> {
    const userPassword = this.pdfPassword.trim();
    if (!userPassword) {
      if (requirePassword) throw new Error('Enter a PDF password first.');
      return bytes;
    }
    if (this.isMobileScreen()) {
      throw new Error('Password encryption uses qpdf-wasm and is disabled on mobile. Export without password or use desktop.');
    }
    const ownerPassword = this.ownerPassword.trim() || userPassword;
    return this.runQpdf(bytes, ['--encrypt', userPassword, ownerPassword, '256', '--']);
  }

  private async mergePdfs(): Promise<void> {
    if (!this.extraFiles.length) throw new Error('Choose extra PDFs to merge first.');
    // Merge has its own native-PDF assembly route. It must never enter a
    // visual-rebuild path: every unchanged page remains an original page
    // object, while only pages with real edits receive extra drawing commands.
    const output = this.currentBytes.length ? await this.createMergePdf() : await PDFDocument.create();
    for (const file of this.extraFiles) {
      const incoming = await PDFDocument.load(file.bytes);
      const copied = await output.copyPages(incoming, incoming.getPageIndices());
      copied.forEach((page) => output.addPage(page));
    }
    const bytes = await output.save({ useObjectStreams: true });
    await this.loadBytes(new Uint8Array(bytes), 'merged.pdf');
    this.extraFiles = [];
    this.status = 'Merged PDFs into the workspace.';
  }

  private async createMergePdf(): Promise<PDFDocument> {
    const source = await this.loadSourcePdfDocument();
    const output = await PDFDocument.create();
    const hasHtmlEdits = this.htmlTextItems.some((item) => this.htmlTextChanged(item));

    for (const page of this.pages) {
      if (page.blank) {
        const blank = output.addPage([page.width, page.height]);
        blank.setRotation(degrees((page.rotation + 360) % 360));
        continue;
      }

      // copyPages retains the source content streams, embedded fonts, vector
      // graphics, images, crop boxes and annotations. Reordering is simply
      // the order in which these original page objects are added.
      const [copied] = await output.copyPages(source, [page.sourceIndex]);
      copied.setRotation(degrees((copied.getRotation().angle + page.rotation + 360) % 360));
      output.addPage(copied);
    }

    // Both helpers already filter by pageId. Calling them only when there is
    // a real edit means untouched pages get no rebuilt text or overlay output.
    if (hasHtmlEdits) await this.applyHtmlTextEdits(output);
    if (this.overlays.length) await this.applyOverlays(output);
    this.writeMetadata(output);
    return output;
  }

  private async downloadSelectedAsOne(): Promise<void> {
    const selected = this.selectedPages;
    if (!selected.length) throw new Error('Select pages first.');
    const original = this.pages;
    this.pages = selected;
    await this.downloadPdf(true, 'selected-pages.pdf');
    this.pages = original;
  }

  private async downloadSelectedSeparately(): Promise<void> {
    const selected = this.selectedPages;
    if (!selected.length) throw new Error('Select pages first.');
    for (let index = 0; index < selected.length; index += 1) {
      const original = this.pages;
      this.pages = [selected[index]];
      await this.downloadPdf(true, `page-${index + 1}.pdf`);
      this.pages = original;
    }
    this.status = `${selected.length} selected page PDF(s) exported.`;
  }

  private async extractRange(): Promise<void> {
    const indexes = this.parseRange();
    if (!indexes.length) throw new Error('Enter a range like 1-3, 7, 9-10.');
    const original = this.pages;
    this.pages = indexes.map((index) => original[index]).filter(Boolean);
    await this.downloadPdf(true, 'range.pdf');
    this.pages = original;
  }

  private duplicateSelected(): void {
    const additions = this.selectedPages.map((page) => ({ ...page, id: this.createId(), selected: false }));
    this.pages.splice(this.pages.length, 0, ...additions);
    this.afterPageChange(`${additions.length} page(s) duplicated.`);
  }

  private moveSelected(first: boolean): void {
    const selected = this.selectedPages;
    const rest = this.pages.filter((page) => !page.selected);
    this.pages = first ? [...selected, ...rest] : [...rest, ...selected];
    this.afterPageChange(first ? 'Selected pages moved to the front.' : 'Selected pages moved to the end.');
  }

  private sortByParity(oddFirst: boolean): void {
    const odd = this.pages.filter((_, index) => index % 2 === 0);
    const even = this.pages.filter((_, index) => index % 2 === 1);
    this.pages = oddFirst ? [...odd, ...even] : [...even, ...odd];
    this.afterPageChange(oddFirst ? 'Odd pages moved before even pages.' : 'Even pages moved before odd pages.');
  }

  private rotateSelected(amount: number): void {
    const targets = this.selectedPages.length ? this.selectedPages : this.activePage ? [this.activePage] : [];
    targets.forEach((page) => page.rotation = (page.rotation + amount + 360) % 360);
    this.afterPageChange(`Rotated ${targets.length} page(s).`);
  }

  private selectParity(odd: boolean): void {
    this.pages.forEach((page, index) => page.selected = odd ? index % 2 === 0 : index % 2 === 1);
    this.status = odd ? 'Odd pages selected.' : 'Even pages selected.';
  }

  private keepSelected(): void {
    if (!this.selectedPages.length) throw new Error('Select pages to keep.');
    this.pages = this.selectedPages.map((page) => ({ ...page, selected: false }));
    this.afterPageChange('Kept selected pages only.');
  }

  private deleteSelectedPages(): void {
    const removedIds = new Set(this.selectedPages.map((page) => page.id));
    if (!removedIds.size) throw new Error('Select pages to delete.');
    this.pages = this.pages.filter((page) => !removedIds.has(page.id));
    this.overlays = this.overlays.filter((item) => !removedIds.has(item.pageId));
    this.htmlTextItems = this.htmlTextItems.filter((item) => !removedIds.has(item.pageId));
    for (const id of removedIds) delete this.htmlPageBackgrounds[id];
    this.afterPageChange('Selected pages deleted.');
  }

  private removeBlankLikePages(): void {
    const before = this.pages.length;
    this.pages = this.pages.filter((page) => page.width * page.height > 10000);
    this.afterPageChange(`${before - this.pages.length} blank-like page(s) removed.`);
  }

  private async bookletOrder(): Promise<void> {
    if (this.pages.length < 2) throw new Error('Open a PDF with at least two pages to create a booklet order.');
    const ordered: PageItem[] = [];
    let left = 0;
    let right = this.pages.length - 1;
    while (left <= right) {
      if (right >= left) ordered.push(this.pages[right]);
      if (left !== right) ordered.push(this.pages[left]);
      left += 1;
      right -= 1;
    }
    this.pages = ordered;
    this.afterPageChange('Booklet order created.');
    await this.downloadPdf(true, 'booklet-order.pdf');
  }

  private async downloadFittedPdf(width: number, height: number, name: string): Promise<void> {
    const source = await this.createExportPdf(true);
    const output = await PDFDocument.create();
    const embedded = await output.embedPdf(await source.save(), source.getPageIndices());
    embedded.forEach((page) => {
      const target = output.addPage([width, height]);
      const scale = Math.min(width / page.width, height / page.height) * 0.94;
      target.drawPage(page, { x: (width - page.width * scale) / 2, y: (height - page.height * scale) / 2, xScale: scale, yScale: scale });
    });
    this.downloadBlob(await output.save({ useObjectStreams: true }), name, 'application/pdf');
    this.status = `${name} exported.`;
  }
  public selectedFontFamily: string = 'Arial';
  private readonly hindiFontFamilies = [
    'Noto Sans Devanagari', 'Noto Serif Devanagari', 'Noto Sans Devanagari UI', 'Noto Serif Devanagari UI',
    'Mangal', 'Nirmala UI', 'Aparajita', 'Kokila', 'Utsaah', 'Sanskrit 2003', 'Lohit Devanagari',
    'Sahadeva', 'Sarai', 'Chandas', 'Nakula', 'Samarkan', 'Kalimati', 'Gargi', 'Raghu', 'Yogesh',
    'Devanagari Sangam MN', 'Shree Devanagari 714', 'Kruti Dev 010', 'Kruti Dev 020', 'Kruti Dev 040',
    'Chanakya', 'DV-TTSurekh', 'DV-TTYogesh', 'DV-TTShree', 'Akruti Dev', 'APS-DV-Prakash',
    'Arial Unicode MS', 'Noto Sans', 'Noto Serif',
  ];

  public fontChoices = [{ value: 'Arial', label: 'Arial' }];

  private setFontChoices(fonts: GoogleFontItem[]): void {
    const hindi = this.hindiFontFamilies.map(family => ({ value: family, label: `${family} (Hindi)` }));
    const catalog = fonts
      .filter(font => font.family.toLowerCase() !== 'arial')
      .map(font => ({ value: font.family, label: font.family }));
    const choices = [{ value: 'Arial', label: 'Arial' }, ...hindi, ...catalog];
    this.fontChoices = [...new Map(choices.map(font => [font.value.toLowerCase(), font])).values()];
  }

  public onHtmlFontChange(item: HtmlTextItem): void {
    this.fontService.loadFontToDOM(item.fontFamily ?? 'Arial');
    this.markHtmlTextEdit(item);
  }

  public onOverlayFontChange(item: OverlayItem): void {
    this.fontService.loadFontToDOM(item.fontFamily ?? 'Arial');
    this.markOverlayEdit(item);
  }
private addOverlay(kind: OverlayKind, preset?: 'square' | 'whiteout'): void {
  const page = this.activePage;
  if (!page) throw new Error('Load a PDF first.');
  
  const isShape = kind === 'rectangle' || kind === 'ellipse' || kind === 'line';
  const isWhiteout = preset === 'whiteout';
  const shapeColor = isWhiteout ? '#ffffff' : '#dc2626';

  // 1. Determine the dynamic font selection
  let selectedFont = 'Arial'; // Safe layout fallback stack baseline
  if (kind === 'text') {
    // Priority 1: Current value chosen inside your search dropdown selection variable
    // Priority 2: Fallback to the array layout configuration mapping array list if available
    selectedFont = this.selectedFontFamily || this.fontChoices?.[0]?.value || 'Arial';
    
    // 2. Trigger dynamic browser head injection using your injected private font service
    this.fontService.loadFontToDOM(selectedFont);
  }

  this.overlays = [...this.overlays, {
    id: this.createId(),
    pageId: page.id,
    kind,
    text: kind === 'signature' ? 'Signed' : this.editText,
    x: Math.round(page.width * 0.16),
    y: Math.round(page.height * 0.18),
    width: kind === 'text' || kind === 'signature' ? 160 : kind === 'line' ? 180 : preset === 'square' ? 96 : 220,
    height: kind === 'text' || kind === 'signature' ? 42 : kind === 'line' ? 4 : preset === 'square' ? 96 : 58,
    size: kind === 'signature' ? 28 : 18,
    color: isShape ? shapeColor : kind === 'highlight' ? '#facc15' : kind === 'signature' ? '#14532d' : '#111827',
    fillColor: kind === 'rectangle' || kind === 'ellipse' ? '#ffffff' : kind === 'highlight' ? '#facc15' : undefined,
    borderColor: kind === 'rectangle' || kind === 'ellipse' ? shapeColor : undefined,
    fillEnabled: kind === 'highlight' || isWhiteout,
    borderWidth: kind === 'rectangle' || kind === 'ellipse' ? (isWhiteout ? 0 : 2) : undefined,
    opacity: kind === 'highlight' ? 0.35 : 1,
    rotation: 0,
    // 3. Assign the validated Google Font family string properties to the object template
    fontFamily: kind === 'text' ? selectedFont : undefined,
  }];

  this.selectedOverlayId = this.overlays[this.overlays.length - 1].id;
  this.status = `${kind} added to active page.`;
}


  private stampPage(label = this.stampText): void {
    this.editText = label;
    this.addOverlay('signature');
  }

  private watermarkAll(): void {
    for (const page of this.pages) {
      this.overlays.push({
        id: this.createId(),
        pageId: page.id,
        kind: 'text',
        text: this.watermarkText,
        x: Math.round(page.width * 0.28),
        y: Math.round(page.height * 0.45),
        width: 300,
        height: 60,
        size: 36,
        color: '#64748b',
        opacity: 0.25,
      });
    }
    this.status = 'Watermark added to every page.';
  }

  private async downloadWatermarkedPdf(): Promise<void> {
    const before = this.cloneData(this.overlays);
    this.watermarkAll();
    await this.downloadPdf(true, 'watermarked.pdf');
    this.overlays = before;
    this.status = 'Watermarked PDF generated with metadata.';
  }

  private pageNumbers(): void {
    this.pages.forEach((page, index) => {
      this.overlays.push({
        id: this.createId(),
        pageId: page.id,
        kind: 'text',
        text: `${index + 1} / ${this.pages.length}`,
        x: Math.round(page.width / 2 - 24),
        y: this.pageNumberPosition === 'bottom' ? Math.round(page.height - 42) : 24,
        width: 80,
        height: 24,
        size: 11,
        color: '#111827',
        opacity: 0.75,
      });
    });
    this.status = 'Page numbers added.';
  }

  private clearPageEdits(): void {
    const id = this.activePage?.id;
    this.overlays = id ? this.overlays.filter((item) => item.pageId !== id) : this.overlays;
    this.status = 'Active page edits cleared.';
  }

  private async sanitizeMetadata(): Promise<void> {
    const pdf = await this.createPdfDocument(false);
    pdf.setTitle('');
    pdf.setAuthor('');
    pdf.setSubject('');
    pdf.setKeywords([]);
    this.downloadBlob(await pdf.save({ useObjectStreams: true }), 'sanitized.pdf', 'application/pdf');
    this.status = 'Metadata sanitized and exported.';
  }

  private async docInfo(): Promise<void> {
    const pdf = await this.loadSourcePdfDocument();
    this.status = `Title: ${pdf.getTitle() || 'none'} | Author: ${pdf.getAuthor() || 'none'} | Pages: ${pdf.getPageCount()}`;
  }
// private async structuredTextPages(): Promise<
//   {
//     page:number;
//     rows:{
//       y:number;
//       cells:{
//         x:number;
//         text:string
//       }[]
//     }[]
//   }[]
// > {


//   if(!this.pages.length){

//     throw new Error(
//       'Load a PDF first.'
//     );

//   }



//   // already extracted html layer
//   if(this.htmlTextItems.length){


//     return this.pages.map(
//       (page,index)=>({

//         page:index + 1,

//         rows:
//           this.rowsFromPositionedItems(

//             this.htmlTextItems.filter(
//               item=>item.pageId === page.id
//             )

//           )

//       })

//     );

//   }




//   // MuPDF extraction
//   const mupdfItems =
//     await this.mupdfService.extractFonts(
//       this.currentBytes
//     );



//   const results:{
//     page:number;
//     rows:{
//       y:number;
//       cells:{
//         x:number;
//         text:string
//       }[]
//     }[]
//   }[] = [];




//   for(
//     const [index,pageItem]
//     of this.pages.entries()
//   ){


//     const htmlItems =
//       this.textConverter.htmlItemsFromMuPdf(

//         mupdfItems.filter(
//           item =>
//             item.page === index + 1
//         ),


//         pageItem.id

//       );




//     results.push({

//       page:index + 1,


//       rows:
//        this.rowsFromPositionedItems(
//           htmlItems
//        )


//     });


//   }



//   return results;

// }
  // private async structuredTextPages(): Promise<{ page: number; rows: { y: number; cells: { x: number; text: string }[] }[] }[]> {
  //   if (!this.pages.length) throw new Error('Load a PDF first.');
  //   if (this.htmlTextItems.length) {
  //     return this.pages.map((page, index) => ({
  //       page: index + 1,
  //       rows: this.rowsFromPositionedItems(this.htmlTextItems.filter((item) => item.pageId === page.id)),
  //     }));
  //   }

  //   const pdf = await this.openPdfJsDocument();
  //   const results: { page: number; rows: { y: number; cells: { x: number; text: string }[] }[] }[] = [];
  //   for (const [index, pageItem] of this.pages.entries()) {
  //     const page = await pdf.getPage(pageItem.sourceIndex + 1);
  //     const viewport = page.getViewport({ scale: 1, rotation: pageItem.rotation });
  //     const content = await page.getTextContent();
  //     results.push({
  //       page: index + 1,
  //       rows: this.rowsFromPositionedItems(this.textConverter.htmlItemsFromTextContent(content, viewport, pageItem.id)),
  //     });
  //   }
  //   return results;
  // }
private async structuredTextPages(): Promise<
{
  page: number;
  rows: {
    y: number;
    align: 'left' | 'center' | 'right' | 'justify';
    cells: {
      x: number;
      y: number;

      text: string;

      width: number;
      height: number;

      fontFamily: string;
      fontSize: number;

      color: string;

      bold: boolean;
      italic: boolean;
      underline: boolean;
    }[];
  }[];
}[]
> {

  if (!this.pages.length) {
    throw new Error("Load a PDF first.");
  }

  let htmlItems: HtmlTextItem[] = [];

  // Use edited HTML if available
  if (this.htmlTextItems.length) {

    htmlItems = [...this.htmlTextItems];

  } else {

    // Reconstruct from MuPDF
    const mupdfItems =
      await this.mupdfService.extractFonts(
        this.currentBytes
      );

    for (const [index, page] of this.pages.entries()) {

      htmlItems.push(

        ...this.textConverter.htmlItemsFromMuPdf(

          mupdfItems.filter(
            i => i.page === index + 1
          ),

          page.id

        )

      );

    }

  }

  const results: any[] = [];

  for (const [pageIndex, page] of this.pages.entries()) {

    const pageItems = htmlItems

      .filter(
        i => i.pageId === page.id
      )

      .sort((a, b) => {

        if (Math.abs(a.y - b.y) > 3) {
          return a.y - b.y;
        }

        return a.x - b.x;

      });

    const rows: any[] = [];

    for (const item of pageItems) {

      let row = rows.find(
        r => Math.abs(r.y - item.y) < 4
      );

      if (!row) {

        row = {

          y: item.y,

          align: item.textAlign ?? "left",

          cells: []

        };

        rows.push(row);

      }

      row.cells.push({

        x: item.x,

        y: item.y,

        text: item.text,

        width: item.width,

        height: item.height,

        fontFamily:
          item.exactFont ||
          item.fontFamily ||
          "Calibri",

        fontSize:
          item.size ||
          item.originalSize ||
          11,

        color:
          item.color ||
          item.originalColor ||
          "#000000",

        bold:
          item.fontWeight === "700" ||
          item.fontWeight === "bold" ||
          item.originalFontWeight === "700" ||
          item.originalFontWeight === "bold",

        italic:
          item.fontStyle === "italic" ||
          item.originalFontStyle === "italic",

        underline:
          item.textDecoration?.includes("underline") ??
          false

      });

    }

    results.push({

      page: pageIndex + 1,

      rows

    });

  }

  return results;

}
  private rowsFromPositionedItems(items: Pick<HtmlTextItem, 'x' | 'y' | 'text' | 'size' | 'height'>[]): { y: number; cells: { x: number; text: string }[] }[] {
    const rows: { y: number; cells: { x: number; text: string }[] }[] = [];
    for (const item of [...items].sort((a, b) => Math.abs(a.y - b.y) < Math.max(a.size, b.size) * 0.5 ? a.x - b.x : a.y - b.y)) {
      const text = item.text.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const row = rows.find((candidate) => Math.abs(candidate.y - item.y) <= Math.max(item.height, item.size) * 0.65);
      if (row) {
        row.cells.push({ x: item.x, text });
      } else {
        rows.push({ y: item.y, cells: [{ x: item.x, text }] });
      }
    }
    return rows.map((row) => ({ ...row, cells: row.cells.sort((a, b) => a.x - b.x) }));
  }

  private async findText(): Promise<void> {
    const term = this.searchTerm.trim().toLowerCase();
    if (!term) throw new Error('Type a search term first.');
    const pdf = await this.openPdfJsDocument();
    const matches: number[] = [];
    for (let index = 1; index <= pdf.numPages; index += 1) {
      const text = await (await pdf.getPage(index)).getTextContent();
      const pageText = (text.items as unknown[]).map((item) => this.textConverter.isPdfTextItem(item) ? item.str : '').join(' ').toLowerCase();
      if (pageText.includes(term)) matches.push(index);
    }
    this.status = matches.length ? `Found "${term}" on page(s): ${matches.join(', ')}.` : `No matches for "${term}".`;
  }

  private auditDimensions(): void {
    this.status = this.pages.map((page, index) => `P${index + 1}: ${Math.round(page.width)}x${Math.round(page.height)}`).join(' | ');
  }

  private busyMessageFor(action: string): string {
    if (/download|export|zip|rebuild/i.test(action)) return 'Converting';
    if (/compress|optimize|downsample/i.test(action)) return 'Compressing';
    if (/html|inspect|find/i.test(action)) return 'Reading PDF';
    return 'Working';
  }

  private shouldRecordHistory(action: string): boolean {
    return !/^(undo|redo)$/i.test(action)
      && !/download|export|docInfo|countPages|findText|auditDimensions|listSelected/i.test(action);
  }

  private recordHistory(): void {
    this.undoStack.push(this.createSnapshot());
    if (this.undoStack.length > 40) this.undoStack.shift();
    this.redoStack = [];
  }

  private createSnapshot(): EditorSnapshot {
    return {
      pages: this.cloneData(this.pages),
      overlays: this.cloneData(this.overlays),
      htmlTextItems: this.cloneData(this.htmlTextItems),
      htmlPageBackgrounds: { ...this.htmlPageBackgrounds },
      activePageId: this.activePageId,
      selectedOverlayId: this.selectedOverlayId,
      selectedHtmlTextId: this.selectedHtmlTextId,
    };
  }

  private restoreSnapshot(snapshot: EditorSnapshot): void {
    this.pages = this.cloneData(snapshot.pages);
    this.overlays = this.cloneData(snapshot.overlays);
    this.htmlTextItems = this.cloneData(snapshot.htmlTextItems);
    this.htmlPageBackgrounds = { ...snapshot.htmlPageBackgrounds };
    this.activePageId = snapshot.activePageId;
    this.selectedOverlayId = snapshot.selectedOverlayId;
    this.selectedHtmlTextId = snapshot.selectedHtmlTextId;
    if (!this.pages.some((page) => page.id === this.activePageId)) {
      this.activePageId = this.pages[0]?.id ?? '';
    }
    this.queueActiveRender();
    this.queueThumbRender();
  }

  private cloneData<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  private createId(): string {
    const cryptoApi = globalThis.crypto;
    if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
      const values = new Uint32Array(4);
      cryptoApi.getRandomValues(values);
      return Array.from(values, (value) => value.toString(36).padStart(7, '0')).join('-');
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  private async downloadActiveImage(type: 'image/png' | 'image/jpeg', name: string, quality = this.jpegQuality): Promise<void> {
    const active = this.activePage;
    if (!active) throw new Error('No active page.');
    const canvas = await this.renderPageImageForExport(active, this.effectiveImageExportScale());
    const blob = await this.canvasToBlob(canvas, type, type === 'image/jpeg' ? this.effectiveJpegQuality() : undefined);
    this.downloadBlob(blob, name, type);
    this.status = `${name} exported.`;
  }

  private async downloadImagesZip(targets: PageItem[], name: string): Promise<void> {
    if (!targets.length) throw new Error('Select at least one page first.');
    const files: { name: string; data: Uint8Array }[] = [];
    for (const page of targets) {
      const pageIndex = this.pages.indexOf(page) + 1;
      this.busyLabel = `Converting page ${pageIndex}`;
      const canvas = await this.renderPageImageForExport(page, this.effectiveImageExportScale());
      const blob = await this.canvasToBlob(canvas, 'image/png');
      files.push({
        name: `page-${String(pageIndex).padStart(3, '0')}.png`,
        data: new Uint8Array(await blob.arrayBuffer()),
      });
    }
    this.downloadBlob(this.createZip(files), name, 'application/zip');
    this.status = `${targets.length} page image(s) exported in ${name}.`;
  }

  private async downloadRasterPdf(name: string): Promise<void> {
    const output = await PDFDocument.create();
    const scale = this.effectiveCompressionScale();
    const quality = this.effectiveCompressionQuality();
    // Compression used to rasterize every page. That made an untouched page
    // look different because its original fonts, vectors, transparency and
    // page boxes were replaced by a JPEG. Keep the original page object when
    // it has no visual edits; only flatten pages that actually need it.
    const needsSourcePages = this.pages.some((page) => !this.pageHasEdits(page) && !page.blank);
    const source = needsSourcePages ? await this.loadSourcePdfDocument() : undefined;
    let flattenedPages = 0;
    let preservedPages = 0;

    for (const [pageIndex, page] of this.pages.entries()) {
      const pageNumber = pageIndex + 1;
      if (!this.pageHasEdits(page) && !page.blank) {
        this.busyLabel = `Preserving page ${pageNumber}`;
        const [copied] = await output.copyPages(source!, [page.sourceIndex]);
        copied.setRotation(degrees((copied.getRotation().angle + page.rotation + 360) % 360));
        output.addPage(copied);
        preservedPages += 1;
        continue;
      }

      if (page.blank) {
        this.busyLabel = `Adding blank page ${pageNumber}`;
        const blank = output.addPage([page.width, page.height]);
        blank.setRotation(degrees((page.rotation + 360) % 360));
        continue;
      }

      this.busyLabel = `Compressing edited page ${pageNumber}`;
      const canvas = await this.renderEditedPageCanvas(page, scale);
      const blob = await this.canvasToBlob(canvas, 'image/jpeg', quality);
      const image = await output.embedJpg(await blob.arrayBuffer());
      const target = output.addPage([page.width, page.height]);
      target.drawImage(image, { x: 0, y: 0, width: page.width, height: page.height });
      canvas.width = 0;
      canvas.height = 0;
      flattenedPages += 1;
    }
    this.writeMetadata(output);
    this.downloadBlob(await output.save({ useObjectStreams: true }), name, 'application/pdf');
    this.status = flattenedPages
      ? `Compressed ${flattenedPages} edited page(s) at level ${this.compressionLevel}; preserved ${preservedPages} untouched page(s) with their original layout and fonts.`
      : `No edited pages to flatten. Preserved ${preservedPages} page(s) with their original layout and fonts.`;
  }

  private effectiveImageExportScale(): number {
    return Math.max(2, Math.min(7, this.imageExportScale));
  }

  private effectiveJpegQuality(): number {
    return Math.max(0.35, Math.min(1, this.jpegQuality));
  }

  private effectiveCompressionScale(): number {
    const levelScale = 1.8 - (Math.min(5, Math.max(1, this.compressionLevel)) - 1) * 0.28;
    return Math.max(0.55, Math.min(2.2, Math.min(this.compressionScale, levelScale)));
  }

  private effectiveCompressionQuality(): number {
    const levelQuality = 0.9 - (Math.min(5, Math.max(1, this.compressionLevel)) - 1) * 0.12;
    return Math.max(0.25, Math.min(0.95, Math.min(this.compression, levelQuality)));
  }

  private async downloadVisualRebuildPdf(): Promise<void> {
    const output = await PDFDocument.create();
    for (const page of this.pages) {
      const canvas = await this.renderEditedPageCanvas(page, 2);
      const bytes = await fetch(canvas.toDataURL('image/jpeg', this.effectiveJpegQuality())).then((response) => response.arrayBuffer());
      const image = await output.embedJpg(bytes);
      const target = output.addPage([page.width, page.height]);
      target.drawImage(image, { x: 0, y: 0, width: page.width, height: page.height });
    }
    this.writeMetadata(output);
    this.downloadBlob(await output.save({ useObjectStreams: true }), 'visual-rebuild.pdf', 'application/pdf');
    this.status = 'Visual PDF rebuilt from canvas. Placement matches the screen, but text is flattened.';
  }

  private async downloadHtmlRebuildPdf(): Promise<void> {
    const output = await this.createVisualHtmlRebuildPdf();
    this.downloadBlob(await output.save({ useObjectStreams: true, addDefaultPage: false }), 'html-rebuild.pdf', 'application/pdf');
    const editedCount = this.htmlTextItems.filter((item) => this.htmlTextChanged(item)).length;
    this.status = editedCount
      ? `HTML rebuilt PDF exported with ${editedCount} edited text fragment(s). Reconstructed chart pages were exported as structured visuals.`
      : 'HTML rebuilt PDF exported with reconstructed page structure preserved visually.';
  }

  private async createVisualHtmlRebuildPdf(flattenAllPages = false): Promise<PDFDocument> {
    const output = await PDFDocument.create();
    const source = flattenAllPages ? undefined : await this.loadSourcePdfDocument();
    for (const page of this.pages) {
      const htmlItems = this.htmlTextItems.filter((item) => item.pageId === page.id);
      const hasRebuild = flattenAllPages || this.pageHasEdits(page);
      if (hasRebuild) {
        const canvas = await this.renderHtmlPageCanvas(page, htmlItems.filter((item) => this.htmlTextChanged(item)), this.effectiveHtmlBackgroundScale());
        const imageBlob = await this.canvasToBlob(canvas, 'image/jpeg', this.effectiveJpegQuality());
        const image = await output.embedJpg(await imageBlob.arrayBuffer());
        const target = output.addPage([page.width, page.height]);
        target.drawImage(image, { x: 0, y: 0, width: page.width, height: page.height });
        canvas.width = 0;
        canvas.height = 0;
      } else {
        if (page.blank) {
          const blank = output.addPage([page.width, page.height]);
          blank.setRotation(degrees((page.rotation + 360) % 360));
          continue;
        }
        const [copied] = await output.copyPages(source!, [page.sourceIndex]);
        copied.setRotation(degrees((copied.getRotation().angle + page.rotation + 360) % 360));
        output.addPage(copied);
      }
    }
    this.writeMetadata(output);
    return output;
  }

  private async renderHtmlPageCanvas(pageItem: PageItem, htmlItems: HtmlTextItem[], scale: number): Promise<HTMLCanvasElement> {
    const safeScale = this.safePdfRenderScale(pageItem.width, pageItem.height, scale);
    const canvas = await this.renderPageCanvas(pageItem, safeScale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable.');

    for (const item of htmlItems) {
      this.maskOriginalHtmlTextOnCanvas(context, item, safeScale);
      await this.paintHtmlTextToCanvas(context, item, safeScale);
    }
    for (const overlay of this.overlays.filter((item) => item.pageId === pageItem.id)) {
      await this.paintOverlayToCanvas(context, overlay, safeScale);
    }
    return canvas;
  }

  private async renderEditedPageCanvas(pageItem: PageItem, scale: number): Promise<HTMLCanvasElement> {
    const htmlItems = this.htmlTextItems.filter((item) => item.pageId === pageItem.id && this.htmlTextChanged(item));
    return htmlItems.length
      ? this.renderHtmlPageCanvas(pageItem, htmlItems, scale)
      : this.renderCompositePageCanvas(pageItem, scale);
  }

  private async renderPageImageForExport(pageItem: PageItem, scale: number): Promise<HTMLCanvasElement> {
    return this.pageHasEdits(pageItem)
      ? this.renderEditedPageCanvas(pageItem, scale)
      : this.renderPageCanvas(pageItem, scale);
  }

  private pageHasEdits(pageItem: PageItem): boolean {
    return this.overlays.some((item) => item.pageId === pageItem.id)
      || this.htmlTextItems.some((item) => item.pageId === pageItem.id && this.htmlTextChanged(item));
  }

  private async paintHtmlTextToCanvas(context: CanvasRenderingContext2D, item: HtmlTextItem, scale: number): Promise<void> {
    context.save();
    const weight = this.htmlFontWeight(item.fontWeight);
    const style = item.fontStyle === 'italic' ? 'italic' : 'normal';
    const family = item.fontFamily || 'Times New Roman, Georgia, serif';
    const fontSize = Math.max(6, item.size * scale * 0.98);
    const lineHeight = Math.max(fontSize * 1.05, (item.height || item.size * 1.15) * scale * 0.98);
    const boxWidth = Math.max(item.width, this.measureHtmlTextWidth(item));
    const boxHeight = Math.max(item.height, item.size * 1.12);
    const canvasFamily = family.includes(',')
      ? family
      : `"${family.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    await this.fontService.loadFontToDOM(family);
    const font = `${style} ${weight} ${fontSize}px ${canvasFamily}`;
    try {
      await document.fonts.load(font, item.text);
    } catch {
      // Use the browser's installed fallback if the selected font is unavailable.
    }
    context.font = font;
    context.fillStyle = item.color ?? '#111111';
    context.textBaseline = 'alphabetic';
    context.textAlign = item.textAlign === 'center' ? 'center' : item.textAlign === 'right' ? 'right' : 'left';
    item.text.split(/\r?\n/).forEach((line, index) => {
      const x = item.textAlign === 'center'
        ? (item.x + boxWidth / 2) * scale
        : item.textAlign === 'right'
          ? (item.x + boxWidth) * scale
          : item.x * scale;
      const y = item.y * scale + index * lineHeight + fontSize * 0.82;
      const hasBackground = !this.isTransparentColor(item.backgroundColor);
      if (hasBackground) {
        context.fillStyle = item.backgroundColor || '#ffffff';
        context.fillRect(item.x * scale - 2, y - 2, boxWidth * scale + 4, boxHeight * scale + 4);
      }
      context.fillStyle = item.color ?? '#111111';
      context.fillText(line, x, y, boxWidth * scale);
      if (item.textDecoration === 'underline') {
        const underlineY = y + fontSize * 0.98;
        const textWidth = Math.min(context.measureText(line).width, item.width * scale);
        const underlineStart = item.textAlign === 'center'
          ? x - textWidth / 2
          : item.textAlign === 'right'
            ? x - textWidth
            : x;
        context.beginPath();
        context.moveTo(underlineStart, underlineY);
        context.lineTo(underlineStart + textWidth, underlineY);
        context.lineWidth = Math.max(1, scale * 0.5);
        context.strokeStyle = item.color ?? '#0000ee';
        context.stroke();
      }
    });
    context.restore();
  }

  private maskOriginalHtmlTextOnCanvas(
    context: CanvasRenderingContext2D,
    item: HtmlTextItem,
    scale: number,
  ): void {
    context.save();
    context.fillStyle = item.eraseColor ?? '#ffffff';
    context.fillRect(
      item.originalX * scale - 1,
      item.originalY * scale - 1,
      item.originalWidth * scale + 2,
      item.originalHeight * scale + 2,
    );
    context.restore();
  }

  // private async renderPageCanvas(pageItem: PageItem, scale: number): Promise<HTMLCanvasElement> {
  //   if (pageItem.blank) {
  //     const canvas = document.createElement('canvas');
  //     const context = canvas.getContext('2d');
  //     if (!context) throw new Error('Canvas unavailable.');
  //     this.paintBlankCanvas(canvas, context, pageItem, scale, false);
  //     return canvas;
  //   }
  //   const pdf = await this.openPdfJsDocument();
  //   const sourcePage = await pdf.getPage(pageItem.sourceIndex + 1);
  //   const safeScale = this.safePdfRenderScale(pageItem.width, pageItem.height, scale);
  //   const viewport = sourcePage.getViewport({ scale: safeScale, rotation: pageItem.rotation });
  //   const canvas = document.createElement('canvas');
  //   const context = canvas.getContext('2d');
  //   if (!context) throw new Error('Canvas unavailable.');
  //   canvas.width = Math.floor(viewport.width);
  //   canvas.height = Math.floor(viewport.height);
  //   await sourcePage.render({ canvas, canvasContext: context, viewport }).promise;
  //   return canvas;
  // }

  private pdfDocumentCache:any = null;

  private async resetCachedPdfDocument(): Promise<void> {
    const cachedDocument = this.pdfDocumentCache;
    this.pdfDocumentCache = null;
    // A cached PDF.js document belongs to the previous file. Reusing it makes
    // the next selection render stale pages (or fail when the page counts
    // differ). Cancel current work before releasing its PDF.js resources.
    this.activeRenderToken += 1;
    this.activeRenderTask?.cancel();
    this.activeRenderTask = undefined;
    if (!cachedDocument) return;
    try {
      cachedDocument.cleanup?.();
      await cachedDocument.destroy?.();
    } catch (error) {
      // PDF.js may reject destroy while a cancelled render is settling. The
      // cache is already detached, so this cannot affect the next document.
      console.debug('Previous PDF renderer released after cancellation.', error);
    }
  }


private async getPdfDocument(): Promise<{ numPages: number; getPage: (pageNumber: number) => Promise<any> }> {

  if(this.pdfDocumentCache){
    return this.pdfDocumentCache;
  }


  this.pdfDocumentCache =
    await this.openPdfJsDocument();


  return this.pdfDocumentCache;
}
private async renderPageCanvas(
  pageItem: PageItem,
  scale:number
):Promise<HTMLCanvasElement>{

  const safeScale = this.safePdfRenderScale(
    pageItem.width,
    pageItem.height,
    scale
  );


  if(pageItem.blank){


    const canvas =
      document.createElement('canvas');


    const context =
      canvas.getContext('2d');


    if(!context)
      throw new Error(
        'Canvas unavailable.'
      );


    this.paintBlankCanvas(
      canvas,
      context,
      pageItem,
      safeScale,
      false
    );


    return canvas;

  }



  const pdf =
    await this.getPdfDocument();



  const sourcePage =
    await pdf.getPage(
      pageItem.sourceIndex + 1
    );



  const viewport =
    sourcePage.getViewport({

      scale:safeScale,

      rotation:
        pageItem.rotation

    });



  const canvas =
    document.createElement('canvas');


  const context =
    canvas.getContext('2d');



  if(!context)
    throw new Error(
      'Canvas unavailable.'
    );



  canvas.width =
    Math.floor(
      viewport.width
    );


  canvas.height =
    Math.floor(
      viewport.height
    );



  await sourcePage.render({

    canvas,

    canvasContext:context,

    viewport

  }).promise;



  return canvas;

}

  private async renderCompositePageCanvas(pageItem: PageItem, scale: number): Promise<HTMLCanvasElement> {
    const safeScale = this.safePdfRenderScale(pageItem.width, pageItem.height, scale);
    const canvas = await this.renderPageCanvas(pageItem, safeScale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable.');

    for (const overlay of this.overlays.filter((item) => item.pageId === pageItem.id)) {
      await this.paintOverlayToCanvas(context, overlay, safeScale);
    }
    return canvas;
  }

  private async paintOverlayToCanvas(context: CanvasRenderingContext2D, overlay: OverlayItem, scale: number): Promise<void> {
    context.save();
    context.globalAlpha = overlay.opacity;
    const x = overlay.x * scale;
    const y = overlay.y * scale;
    const width = overlay.width * scale;
    const height = overlay.height * scale;
    context.translate(x + width / 2, y + height / 2);
    context.rotate(((overlay.rotation ?? 0) * Math.PI) / 180);
    context.translate(-width / 2, -height / 2);

    if (overlay.kind === 'image' && overlay.imageData) {
      const image = await this.loadImageElement(overlay.imageData);
      const cropX = ((overlay.cropX ?? 0) / 100) * image.naturalWidth;
      const cropY = ((overlay.cropY ?? 0) / 100) * image.naturalHeight;
      const cropWidth = ((overlay.cropWidth ?? 100) / 100) * image.naturalWidth;
      const cropHeight = ((overlay.cropHeight ?? 100) / 100) * image.naturalHeight;
      context.drawImage(image, cropX, cropY, cropWidth, cropHeight, 0, 0, width, height);
    } else if (overlay.kind === 'rectangle' || overlay.kind === 'highlight') {
      if (overlay.kind === 'highlight' || overlay.fillEnabled) {
        context.fillStyle = overlay.kind === 'highlight' ? overlay.fillColor ?? '#facc15' : overlay.fillColor ?? overlay.color;
        context.fillRect(0, 0, width, height);
      }
      if (overlay.kind === 'rectangle') {
        context.strokeStyle = overlay.borderColor ?? overlay.color;
        context.lineWidth = Math.max(0, (overlay.borderWidth ?? 2) * scale);
        if (context.lineWidth > 0) context.strokeRect(0, 0, width, height);
      }
    } else if (overlay.kind === 'ellipse') {
      context.beginPath();
      context.ellipse(width / 2, height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
      if (overlay.fillEnabled) {
        context.fillStyle = overlay.fillColor ?? overlay.color;
        context.fill();
      }
      context.strokeStyle = overlay.borderColor ?? overlay.color;
      context.lineWidth = Math.max(0, (overlay.borderWidth ?? 2) * scale);
      if (context.lineWidth > 0) context.stroke();
    } else if (overlay.kind === 'line') {
      context.strokeStyle = overlay.color;
      context.lineWidth = Math.max(1, height);
      context.beginPath();
      context.moveTo(0, height / 2);
      context.lineTo(width, height / 2);
      context.stroke();
    } else {
      const weight = Number(overlay.fontWeight) >= 600 || overlay.fontWeight === 'bold' ? '700' : '400';
      const style = overlay.fontStyle === 'italic' ? 'italic' : 'normal';
      const family = overlay.fontFamily || 'Arial, Helvetica, sans-serif';
      // Font picker values are often multiword names (for example "Open Sans").
      // Quote those names in the canvas shorthand; otherwise the browser can
      // reject the shorthand and silently keep the canvas's previous font.
      const canvasFamily = family.includes(',')
        ? family
        : `"${family.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      await this.fontService.loadFontToDOM(family);
      const fontSize = overlay.size * scale;
      const font = `${style} ${weight} ${fontSize}px ${canvasFamily}`;
      try {
        await document.fonts.load(font, overlay.text);
      } catch {
        // Fall back to the browser's installed font if the chosen web font is unavailable.
      }
      context.font = font;
      context.fillStyle = overlay.color;
      context.textBaseline = 'top';
      context.fillText(overlay.text, 0, 0);
    }

    context.restore();
  }

  private loadImageElement(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Could not render image overlay.'));
      image.src = src;
    });
  }

  private canvasToBlob(canvas: HTMLCanvasElement, type: 'image/png' | 'image/jpeg', quality?: number): Promise<Blob> {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Could not encode page image.')), type, quality);
    });
  }

  private async croppedImageDataUrl(overlay: OverlayItem): Promise<string> {
    if (!overlay.imageData || (
      (overlay.cropX ?? 0) <= 0
      && (overlay.cropY ?? 0) <= 0
      && (overlay.cropWidth ?? 100) >= 100
      && (overlay.cropHeight ?? 100) >= 100
    )) {
      return overlay.imageData ?? '';
    }
    const image = await this.loadImageElement(overlay.imageData);
    const cropX = ((overlay.cropX ?? 0) / 100) * image.naturalWidth;
    const cropY = ((overlay.cropY ?? 0) / 100) * image.naturalHeight;
    const cropWidth = Math.max(1, ((overlay.cropWidth ?? 100) / 100) * image.naturalWidth);
    const cropHeight = Math.max(1, ((overlay.cropHeight ?? 100) / 100) * image.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(cropWidth);
    canvas.height = Math.round(cropHeight);
    const context = canvas.getContext('2d');
    if (!context) return overlay.imageData;
    context.drawImage(image, cropX, cropY, cropWidth, cropHeight, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL(overlay.imageType === 'jpg' ? 'image/jpeg' : 'image/png', this.effectiveJpegQuality());
  }

  private async renderActivePageCanvas(scale: number): Promise<HTMLCanvasElement> {
    const active = this.activePage;
    if (!active) throw new Error('No active page.');
    const pdf = await this.openPdfJsDocument();
    const sourcePage = await pdf.getPage(active.sourceIndex + 1);
    const viewport = sourcePage.getViewport({ scale, rotation: active.rotation });
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable.');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await sourcePage.render({ canvas, canvasContext: context, viewport }).promise;
    return canvas;
  }

  private parseRange(): number[] {
    const values = new Set<number>();
    for (const part of this.rangeText.split(',')) {
      const clean = part.trim();
      if (!clean) continue;
      const [startRaw, endRaw] = clean.split('-').map((value) => Number(value.trim()));
      const start = Number.isFinite(startRaw) ? startRaw : 0;
      const end = Number.isFinite(endRaw) ? endRaw : start;
      for (let index = Math.max(1, start); index <= Math.min(this.pages.length, end); index += 1) values.add(index - 1);
    }
    return [...values].sort((a, b) => a - b);
  }

  private afterPageChange(message: string): void {
    if (!this.pages.length) {
      this.activePageId = '';
      this.status = 'No pages left in workspace.';
      return;
    }
    if (!this.pages.some((page) => page.id === this.activePageId)) {
      this.activePageId = this.pages[0].id;
    }
    this.status = message;
    this.queueActiveRender();
    this.queueThumbRender();
  }

  private readFileAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('Could not read image file.'));
      reader.readAsDataURL(file);
    });
  }

  private getImageSize(src: string): Promise<{ width: number; height: number }> {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
      image.onerror = () => reject(new Error('Could not load image.'));
      image.src = src;
    });
  }

  private measureHtmlTextWidth(item: HtmlTextItem): number {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) return Math.max(40, item.text.length * (item.size * 0.55));
    const weight = this.htmlFontWeight(item.fontWeight);
    const style = item.fontStyle === 'italic' ? 'italic' : 'normal';
    const family = item.fontFamily || 'Times New Roman, Georgia, serif';
    context.font = `${style} ${weight} ${item.size}px ${family}`;
    const longestLine = item.text.split(/\r?\n/)
      .reduce((widest, line) => Math.max(widest, context.measureText(line || 'M').width), 0);
    return Math.max(1, longestLine + 2);
  }

  private fitHtmlTextBox(item: HtmlTextItem): void {
    const page = this.pages.find((candidate) => candidate.id === item.pageId);
    item.width = Math.max(item.width, this.measureHtmlTextWidth(item));
    item.height = Math.max(item.height, Math.ceil(item.text.split(/\r?\n/).length * item.size * 1.1));
    if (page && item.width <= page.width) {
      item.x = Math.max(0, Math.min(item.x, page.width - item.width));
    }
  }

  private htmlFontWeight(fontWeight?: string): string {
    return Number(fontWeight) >= 600 || fontWeight === 'bold' ? '700' : '400';
  }

  private isWhiteColor(color?: string): boolean {
    const normalized = (color ?? '').toLowerCase();
    return normalized === '#ffffff' || normalized === 'white' || normalized === 'transparent';
  }

  private isTransparentColor(color?: string): boolean {
    return !color || color.toLowerCase() === 'transparent';
  }

  private hexToRgb(hex: string): ReturnType<typeof rgb> {
    const [redRaw, greenRaw, blueRaw] = this.hexToRgbValues(hex) ?? [255, 255, 255];
    const red = redRaw / 255;
    const green = greenRaw / 255;
    const blue = blueRaw / 255;
    return rgb(red, green, blue);
  }

  private hexToRgbValues(hex: string): [number, number, number] | undefined {
    const value = hex.replace('#', '').trim();
    if (!/^[0-9a-f]{6}$/i.test(value)) return undefined;
    return [
      parseInt(value.slice(0, 2), 16),
      parseInt(value.slice(2, 4), 16),
      parseInt(value.slice(4, 6), 16),
    ];
  }

  private downloadBlob(data: Blob | Uint8Array<ArrayBufferLike> | ArrayBuffer | string, name: string, type: string): void {
    const blob = data instanceof Blob ? data : new Blob([this.asBlobPart(data)], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    // Keep the object URL alive long enough for Chromium/Electron to begin
    // reading it. Revoking in the same task can silently cancel a generated
    // PDF download, especially after a longer asynchronous export.
    setTimeout(() => {
      link.remove();
      URL.revokeObjectURL(url);
    }, 1_000);
  }

  private asBlobPart(data: Uint8Array<ArrayBufferLike> | ArrayBuffer | string): BlobPart {
    if (typeof data === 'string' || data instanceof ArrayBuffer) return data;
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    return copy;
  }

  private utf8(value: string): Uint8Array {
    return new TextEncoder().encode(value);
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private docxParagraph(text: string, pageBreak = false): string {
    const breakXml = pageBreak ? '<w:r><w:br w:type="page"/></w:r>' : '';
    return `<w:p>${breakXml}<w:r><w:t xml:space="preserve">${this.escapeHtml(text)}</w:t></w:r></w:p>`;
  }

  private createZip(files: { name: string; data: Uint8Array }[]): Uint8Array {
    const localParts: Uint8Array[] = [];
    const centralParts: Uint8Array[] = [];
    let offset = 0;

    for (const file of files) {
      const nameBytes = new TextEncoder().encode(file.name);
      const crc = this.crc32(file.data);
      const local = this.zipHeader(0x04034b50, nameBytes, file.data.length, crc, offset);
      localParts.push(local, file.data);
      centralParts.push(this.zipHeader(0x02014b50, nameBytes, file.data.length, crc, offset));
      offset += local.length + file.data.length;
    }

    const centralOffset = offset;
    const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
    const end = new Uint8Array(22);
    const view = new DataView(end.buffer);
    view.setUint32(0, 0x06054b50, true);
    view.setUint16(8, files.length, true);
    view.setUint16(10, files.length, true);
    view.setUint32(12, centralSize, true);
    view.setUint32(16, centralOffset, true);
    return this.concatBytes([...localParts, ...centralParts, end]);
  }

  private zipHeader(signature: number, nameBytes: Uint8Array, size: number, crc: number, offset: number): Uint8Array {
    const isCentral = signature === 0x02014b50;
    const header = new Uint8Array((isCentral ? 46 : 30) + nameBytes.length);
    const view = new DataView(header.buffer);
    view.setUint32(0, signature, true);
    if (isCentral) {
      view.setUint16(4, 20, true);
      view.setUint16(6, 20, true);
      view.setUint32(16, crc, true);
      view.setUint32(20, size, true);
      view.setUint32(24, size, true);
      view.setUint16(28, nameBytes.length, true);
      view.setUint32(42, offset, true);
      header.set(nameBytes, 46);
    } else {
      view.setUint16(4, 20, true);
      view.setUint32(14, crc, true);
      view.setUint32(18, size, true);
      view.setUint32(22, size, true);
      view.setUint16(26, nameBytes.length, true);
      header.set(nameBytes, 30);
    }
    return header;
  }

  private crc32(data: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1) {
        crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  private concatBytes(parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const output = new Uint8Array(total);
    let cursor = 0;
    for (const part of parts) {
      output.set(part, cursor);
      cursor += part.length;
    }
    return output;
  }
}
