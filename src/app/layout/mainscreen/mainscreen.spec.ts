import { ComponentFixture, TestBed } from '@angular/core/testing';

import { Mainscreen } from './mainscreen';
import { MuPdfService } from '../services/mupdf/pdf-extract.service';

describe('Mainscreen', () => {
  let component: Mainscreen;
  let fixture: ComponentFixture<Mainscreen>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [Mainscreen],
      providers: [{ provide: MuPdfService, useValue: { extractFonts: async () => [] } }],
    }).compileComponents();

    fixture = TestBed.createComponent(Mainscreen);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
