import { TestBed } from '@angular/core/testing';
import { SimpleChange } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VisitSummaryComponent } from './visit-summary.component';

const summary = {
  totalVisits: 6,
  visits: [{
    visitId: 1, date: '2026-10-05', diagnosis: 'Migraine', medicines: ['Naproxen 500 mg'],
    notes: 'headache for two days, worse in the evening', summary: 'headache for two days.'
  }]
};

async function render(installed: boolean, role = 'doctor') {
  const ai = { status: vi.fn().mockResolvedValue({ installed }), summariseVisits: vi.fn().mockResolvedValue(summary) };
  (window as any).electron = { ai };
  const fixture = TestBed.createComponent(VisitSummaryComponent);
  const component = fixture.componentInstance;
  component.patientId = 12;
  component.visitCount = 6;
  component.role = role;
  component.ngOnChanges({ patientId: new SimpleChange(null, 12, true) });
  await fixture.whenStable();
  fixture.detectChanges();
  const element: HTMLElement = fixture.nativeElement;
  const find = (id: string) => element.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const settle = async () => { await fixture.whenStable(); fixture.detectChanges(); };
  return { fixture, component, element, find, settle, ai };
}

describe('VisitSummaryComponent', () => {
  afterEach(() => { delete (window as any).electron; });

  it('shows nothing where the add-on is not installed, or to staff who are not clinicians', async () => {
    expect((await render(false)).find('visit-summary')).toBeNull();
    TestBed.resetTestingModule();
    expect((await render(true, 'nurse')).find('visit-summary')).toBeNull();
  });

  it('asks only when pressed, marks the AI line and keeps the notes one click away', async () => {
    const { find, element, settle, ai } = await render(true);
    expect(ai.summariseVisits).not.toHaveBeenCalled();

    find('visit-summary-run')!.click();
    await settle();

    expect(ai.summariseVisits).toHaveBeenCalledWith(12);
    expect(find('visit-summary-line')!.textContent).toContain('Migraine');
    expect(find('visit-summary-line')!.textContent).toContain('Naproxen 500 mg');
    expect(find('visit-summary-line')!.textContent).toContain('AI');
    expect(find('visit-summary-ai')!.textContent).toBe('headache for two days.');
    expect(find('visit-summary-caveat')!.textContent).toContain('1 of 6 visits');
    expect(find('visit-summary-caveat')!.textContent).toContain('Check the full notes');

    Array.from(element.querySelectorAll('button')).find((b) => b.textContent!.includes('full notes'))!.click();
    await settle();
    expect(find('visit-summary-notes')!.textContent).toContain('worse in the evening');
  });

  it('drops an answer that arrives after the patient changed', async () => {
    const { component, ai } = await render(true);
    let answer!: (value: unknown) => void;
    ai.summariseVisits.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const pending = component.summarise();
    component.patientId = 13;
    component.ngOnChanges({ patientId: new SimpleChange(12, 13, false) });
    answer(summary);
    await pending;
    expect(component.summary).toBeNull();
    expect(component.busy).toBe(false);
  });

  it('says so when it fails', async () => {
    const { find, settle, ai } = await render(true);
    ai.summariseVisits.mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    find('visit-summary-run')!.click();
    await settle();
    expect(find('visit-summary-error')!.textContent).toContain('record is unchanged');
  });
});
