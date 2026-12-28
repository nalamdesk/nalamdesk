import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DataService } from '../services/api.service';
import { AuthService } from '../services/auth.service';
import { CloudOfferService } from '../services/cloud-offer.service';
import { CloudService } from '../services/cloud.service';
import { DialogService } from '../shared/services/dialog.service';
import { ToastService } from '../shared/services/toast.service';
import { TourService } from '../shared/services/tour.service';
import { signedInFacility } from '../settings/facilities-admin.component';
import { GettingStartedComponent } from './getting-started.component';

describe('GettingStartedComponent', () => {
  let facility: any;
  let seeded: boolean;
  let totalPatients: number;
  const start = vi.fn();
  const toast = { success: vi.fn(), error: vi.fn() };
  const open = vi.fn(async () => true);
  let pairing: boolean;
  const invoke = vi.fn(async (method: string, input?: any): Promise<any> => {
    if (method === 'getFacilityAdmin') return { facilities: [facility] };
    if (method === 'saveFacility') facility = input;
    if (method === 'getDemoSeedState') return { seeded };
    if (method === 'getDashboardStats') return { totalPatients };
    if (method === 'seedDemoData') seeded = true;
    if (method === 'clearDemoData') seeded = false;
    return undefined;
  });

  async function show() {
    const fixture = TestBed.createComponent(GettingStartedComponent);
    fixture.detectChanges();
    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    return { page: fixture.componentInstance, html: fixture.nativeElement as HTMLElement, fixture };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    facility = { id: 1, code: 'MAIN', name: 'Clinic', kind: 'clinic', phone: '9876543210', abdm_hfr_id: null };
    seeded = false;
    totalPatients = 0;
    pairing = true;
    TestBed.configureTestingModule({
      imports: [GettingStartedComponent],
      providers: [
        provideRouter([]),
        { provide: DataService, useValue: { invoke } },
        { provide: AuthService, useValue: { getUser: () => ({ role: 'admin', facilityId: 1 }) } },
        { provide: DialogService, useValue: { open } },
        { provide: ToastService, useValue: toast },
        { provide: TourService, useValue: { start } },
        { provide: CloudOfferService, useValue: { load: async () => undefined, pairing: () => pairing } },
        { provide: CloudService, useValue: { onPairingChanged: () => () => undefined, getStatus: async () => ({ state: 'unpaired', configured: true }) } }
      ]
    });
  });

  it('refuses a wrong HFR ID, and saves a right one without losing the rest of the facility', async () => {
    const { page, html, fixture } = await show();
    page.hfr = 'IN12345';
    await page.saveHfr();
    expect(page.hfrError()).toBe('Enter IN followed by 10 digits.');
    expect(invoke).not.toHaveBeenCalledWith('saveFacility', expect.anything());

    page.hfr = ' in2710000123 ';
    await page.saveHfr();
    fixture.detectChanges();
    expect(facility).toMatchObject({ id: 1, code: 'MAIN', phone: '9876543210', abdm_hfr_id: 'IN2710000123' });
    expect(html.querySelector('[data-testid="hfr-saved"]')?.textContent).toContain('IN2710000123');
  });

  it('goes on to connect to ABDM once the HFR ID is saved, where this build can', async () => {
    const before = await show();
    expect(before.html.querySelector('app-cloud-link')).toBeNull();
    facility.abdm_hfr_id = 'IN2710000123';
    const { html } = await show();
    expect(html.querySelector('app-cloud-link')).not.toBeNull();
    pairing = false;
    const without = await show();
    expect(without.html.querySelector('app-cloud-link')).toBeNull();
    expect(without.html.textContent).not.toContain('connect it to ABDM');
  });

  it('never gives the HFR ID to a facility that is not the one signed in to', () => {
    const other = { ...facility, id: 2 };
    expect(signedInFacility([facility, other], 2)).toBe(other);
    expect(signedInFacility([facility, other], undefined)).toBeUndefined();
    expect(signedInFacility([facility], undefined)).toBe(facility);
  });

  it('lets the HFR ID be skipped and added later', async () => {
    const { page, html, fixture } = await show();
    page.skip();
    fixture.detectChanges();
    expect(html.querySelector('#hfr-id')).toBeNull();
    expect(html.textContent).toContain('Skipped for now');
    page.edit();
    fixture.detectChanges();
    expect(html.querySelector('#hfr-id')).not.toBeNull();
  });

  it('loads and removes the demo data, as often as wanted', async () => {
    const { page } = await show();
    expect(page.demo()).toBe('empty');
    await page.changeDemo('load');
    expect(page.demo()).toBe('loaded');
    await page.changeDemo('remove');
    expect(page.demo()).toBe('empty');
    open.mockResolvedValueOnce(false);
    await page.changeDemo('load');
    expect(page.demo()).toBe('empty');
  });

  it('says why demo data cannot be loaded beside own patients', async () => {
    totalPatients = 3;
    const { html } = await show();
    expect(html.querySelector('[data-testid="start-demo"]')?.textContent).toContain('no patients of your own');
    expect(html.querySelector('[data-testid="start-demo"] button')).toBeNull();
  });

  it('starts the tour at any time', async () => {
    const { page } = await show();
    page.tour();
    expect(start).toHaveBeenCalledWith('admin');
  });
});
