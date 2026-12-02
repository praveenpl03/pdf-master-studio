import { TestBed } from '@angular/core/testing';

import { PdfFontDictionaryService } from './pdf-font-dictionary';

describe('PdfFontDictionaryService', () => {
  let service: PdfFontDictionaryService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(PdfFontDictionaryService);
  });

  it('should be created', () => {
    expect(service).toBeTruthy();
  });
});
