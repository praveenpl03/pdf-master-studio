import { Component, EventEmitter, Input, Output, ViewChild } from '@angular/core';
import { Mainscreen } from '../mainscreen/mainscreen';
import { MenuTranslationResult } from '../language-picker/language-picker';

export interface LayeredToolActionContext {
  bytes?: Uint8Array;
  pageNumber: number;
  selectedPageNumbers: number[];
}

export interface LayeredToolDocumentUpdate {
  bytes: Uint8Array;
  fileName: string;
  pageNumber: number;
  selectedPageNumbers: number[];
}

export interface LayeredFontMetadata {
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
  selector: 'app-layered-toolbox-bridge',
  standalone: true,
  imports: [Mainscreen],
  template: `
    <app-pdf-editor #editor [toolboxOnly]="true" [externalLanguagePicker]="true"
      [layeredCanUndo]="layeredCanUndo" [layeredCanRedo]="layeredCanRedo"
      [beforeToolAction]="beforeToolAction"
      (layeredVisualToolRequested)="layeredVisualToolRequested.emit($event)"
      (layeredImageExportRequested)="layeredImageExportRequested.emit($event)"
      (layeredTaskStateChanged)="layeredTaskStateChanged.emit($event)"
      (layeredBookletRequested)="layeredBookletRequested.emit()"
      (layeredExportRequested)="layeredExportRequested.emit($event)"
      (layeredDuplicateRequested)="layeredDuplicateRequested.emit()"
      (layeredRotateRequested)="layeredRotateRequested.emit($event)"
      (layeredHistoryRequested)="layeredHistoryRequested.emit($event)"
      (layeredDocumentChanged)="layeredDocumentChanged.emit($event)"></app-pdf-editor>
  `,
})
export class LayeredToolboxBridge {
  @ViewChild('editor') private editor?: Mainscreen;

  @Input() layeredCanUndo = false;
  @Input() layeredCanRedo = false;
  @Input() beforeToolAction?: () => Promise<LayeredToolActionContext | undefined>;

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
  @Output() layeredDocumentChanged = new EventEmitter<LayeredToolDocumentUpdate>();

  get canUndo(): boolean { return Boolean(this.editor?.canUndo); }
  get canRedo(): boolean { return Boolean(this.editor?.canRedo); }

  applyMenuTranslations(result: MenuTranslationResult): void {
    this.editor?.applyMenuTranslations(result);
  }

  run(action: string): Promise<void> | void {
    return this.editor?.run(action);
  }

  openToolSummarizer(): Promise<void> | void {
    return this.editor?.openToolSummarizer();
  }

  loadFromLayeredEditor(bytes: Uint8Array, fileName: string): Promise<void> | void {
    return this.editor?.loadFromLayeredEditor(bytes, fileName);
  }

  getLayeredTextMetadata(pageNumber: number): LayeredFontMetadata[] {
    return this.editor?.getLayeredTextMetadata(pageNumber) ?? [];
  }

  applyHistoryFromLayeredRoute(action: string): Promise<void> | void {
    return this.editor?.applyHistoryFromLayeredRoute(action);
  }
}
