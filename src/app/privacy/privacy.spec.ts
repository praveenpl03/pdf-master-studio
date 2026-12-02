import { ComponentFixture, TestBed } from '@angular/core/testing';

import { PrivacyModalComponent } from './privacy';

describe('PrivacyModalComponent', () => {
  let component: PrivacyModalComponent;
  let fixture: ComponentFixture<PrivacyModalComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PrivacyModalComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(PrivacyModalComponent);
    component = fixture.componentInstance;
    await fixture.whenStable();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });
});
