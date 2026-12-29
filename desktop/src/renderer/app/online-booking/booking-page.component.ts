import { CommonModule } from '@angular/common';
import { Component, ElementRef, EventEmitter, HostListener, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, ViewChild, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { BookingProfile } from '../../../shared/booking-profile';
import { TranslatePipe } from '../i18n/t.pipe';
import { CloudService } from '../services/cloud.service';
import { isSealedRecords } from '../services/sealed-mode';
import { documentName, finishPrint, preparePrint } from '../shared/print/print';
import { DialogService } from '../shared/services/dialog.service';
import { openInBrowser } from '../shared/services/external-link';
import { ToastService } from '../shared/services/toast.service';
import { bookingErrorText } from './booking-errors';

/** State, its districts and their taluks, as `[code, name, children]` (shared/places.json). */
type Places = [number, string, [number, string, [number, string][]][]][];

/** The words NalamBook's own "List a clinic" form offers; a clinic may type another. */
const SPECIALTIES = [
  'General Practice', 'Children', 'Dentist', 'Skin', 'Eye', 'Women’s health', 'Bones and joints', 'Ear, nose and throat',
  'Heart', 'Diabetes', 'Physiotherapy', 'Ayurveda', 'Siddha', 'Homeopathy'
];

/** The clinic's own NalamBook page: its link, what it says and a poster. */
@Component({
  selector: 'app-booking-page',
  standalone: true,
  imports: [CommonModule, FormsModule, TranslatePipe],
  template: `
    <p *ngIf="failed" role="alert" class="rounded-xl bg-red-50 p-4 text-red-800">{{ failed }}
      <button type="button" class="btn btn-sm btn-ghost" (click)="load()">{{ 'Retry' | t }}</button></p>

    <div *ngIf="profile" class="flex flex-wrap items-start gap-5">
      <div class="flex min-w-0 flex-[999_1_28rem] flex-col gap-5">
        <section class="rounded-xl border border-gray-200 bg-white p-4 md:p-5" aria-labelledby="link-heading">
          <h2 id="link-heading" class="mb-3 font-semibold text-gray-900">{{ 'Your booking link' | t }}</h2>
          <ng-container *ngIf="link as url; else noLink">
            <div class="flex items-center justify-between gap-2 rounded-lg border border-gray-200 bg-gray-50 py-1 pl-4 pr-1">
              <strong class="min-w-0 break-all font-semibold text-gray-900" data-testid="booking-link">{{ shortLink }}</strong>
              <button type="button" class="btn btn-ghost btn-sm h-11 text-primary" (click)="copy()">{{ 'Copy' | t }}</button>
            </div>
            <div *ngIf="!sealed" class="mt-3 flex flex-wrap gap-2">
              <a class="btn btn-primary btn-sm h-11" [href]="shareLink" target="_blank" rel="noopener noreferrer" (click)="open($event, shareLink)">{{ 'Share on WhatsApp' | t }}</a>
              <a class="btn btn-outline btn-sm h-11" [href]="url" target="_blank" rel="noopener noreferrer" (click)="open($event, url)">{{ 'See the page' | t }}</a>
            </div>
          </ng-container>
          <ng-template #noLink><p class="text-gray-600">{{ (listed ? 'Press Save below to get your link.' : 'The link appears once you turn on Taking requests.') | t }}</p></ng-template>
        </section>

        <form (ngSubmit)="save()" class="rounded-xl border border-gray-200 bg-white p-4 md:p-5" aria-labelledby="patients-heading">
          <h2 id="patients-heading" class="mb-3 font-semibold text-gray-900">{{ 'What patients see' | t }}</h2>
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="form-control"><span class="label-text mb-1">{{ 'Clinic name' | t }}</span>
              <input name="name" [(ngModel)]="profile.name" maxlength="80" class="input input-bordered" [disabled]="readOnly" /></label>
            <label class="form-control"><span class="label-text mb-1">{{ 'Speciality' | t }}</span>
              <input name="specialty" [(ngModel)]="profile.specialty" maxlength="80" class="input input-bordered" list="booking-specialties" [disabled]="readOnly" /></label>
            <datalist id="booking-specialties"><option *ngFor="let s of specialties" [value]="s"></option></datalist>
            <label class="form-control"><span class="label-text mb-1">{{ 'Doctor' | t }}</span>
              <input name="doctor" [(ngModel)]="profile.doctor" maxlength="80" class="input input-bordered" [disabled]="readOnly" /></label>
            <label class="form-control"><span class="label-text mb-1">{{ 'Phone' | t }}</span>
              <input name="phone" type="tel" [(ngModel)]="profile.phone" maxlength="20" class="input input-bordered" [disabled]="readOnly" /></label>
            <label class="form-control"><span class="label-text mb-1">{{ 'City' | t }}</span>
              <input name="city" [(ngModel)]="profile.city" maxlength="80" class="input input-bordered" [disabled]="readOnly" /></label>
            <label class="form-control"><span class="label-text mb-1">{{ 'Page address' | t }}</span>
              <input name="slug" [(ngModel)]="profile.slug" maxlength="40" class="input input-bordered" autocapitalize="off" spellcheck="false" [disabled]="readOnly" /></label>
            <label class="form-control sm:col-span-2"><span class="label-text mb-1">{{ 'Address' | t }}</span>
              <input name="address" [(ngModel)]="profile.address" maxlength="200" class="input input-bordered" [disabled]="readOnly" /></label>
          </div>
          <fieldset class="mt-3">
            <legend class="text-sm text-gray-600">{{ 'Patients can filter clinics by place.' | t }}</legend>
            <div class="mt-2 grid gap-3 sm:grid-cols-3">
              <label class="form-control"><span class="label-text mb-1">{{ 'State' | t }}</span>
                <select name="state" [ngModel]="profile.state" (ngModelChange)="chooseState($event)" class="select select-bordered" [disabled]="readOnly">
                  <option [ngValue]="0">{{ 'Choose a state' | t }}</option>
                  <option *ngFor="let p of places" [ngValue]="p[0]">{{ p[1] }}</option>
                </select></label>
              <label class="form-control"><span class="label-text mb-1">{{ 'District' | t }}</span>
                <select name="district" [ngModel]="profile.district" (ngModelChange)="chooseDistrict($event)" class="select select-bordered" [disabled]="readOnly || !profile.state">
                  <option [ngValue]="0">{{ 'Choose a district' | t }}</option>
                  <option *ngFor="let d of districts" [ngValue]="d[0]">{{ d[1] }}</option>
                </select></label>
              <label class="form-control"><span class="label-text mb-1">{{ 'Taluk' | t }}</span>
                <select name="taluk" [(ngModel)]="profile.taluk" class="select select-bordered" [disabled]="readOnly || !profile.district">
                  <option [ngValue]="0">{{ 'Choose a taluk' | t }}</option>
                  <option *ngFor="let k of taluks" [ngValue]="k[0]">{{ k[1] }}</option>
                </select></label>
            </div>
          </fieldset>
          <button type="submit" class="btn btn-outline mt-4" [disabled]="readOnly || saving">{{ (saving ? 'Saving…' : 'Save') | t }}</button>
        </form>
      </div>

      <section *ngIf="qr" class="flex min-w-0 flex-[1_1_18rem] flex-col items-center gap-4 rounded-xl border border-gray-200 bg-white p-4" aria-labelledby="poster-heading">
        <h2 id="poster-heading" class="self-start font-semibold text-gray-900">{{ 'Poster for the front desk' | t }}</h2>
        <div #poster class="flex w-full max-w-xs flex-col items-center gap-4 rounded-xl border border-gray-200 bg-white p-5 text-center text-gray-900">
          <div>
            <p class="text-2xl font-extrabold leading-tight">{{ 'Book your next visit' | t }}</p>
            <p class="text-gray-700">{{ profile.name }}</p>
          </div>
          <img [src]="qr" alt="QR code for the booking page" width="220" height="220" />
          <p class="break-all font-semibold">{{ shortLink }}</p>
          <p class="text-sm text-gray-600">NalamBook</p>
        </div>
        <button type="button" class="btn btn-outline w-full max-w-xs" (click)="print()">{{ 'Print poster' | t }}</button>
      </section>
    </div>
  `
})
export class BookingPageComponent implements OnInit, OnChanges, OnDestroy {
  readonly sealed = isSealedRecords();
  /** Whether the clinic is on NalamBook now. */
  @Input() listed = false;
  /** The clinic's name, city and details were saved. */
  @Output() saved = new EventEmitter<BookingProfile>();
  @ViewChild('poster') poster?: ElementRef<HTMLElement>;

  profile: BookingProfile | null = null;
  siteUrl: string | null = null;
  /** The address saved, so typing in the form does not move the link. */
  private slug = '';
  qr = '';
  saving = false;
  failed = '';
  readOnly = false;
  readonly specialties = SPECIALTIES;
  places: Places = [];

  private readonly cloud = inject(CloudService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);

  ngOnInit() {
    void this.load();
    // Only this page needs the list of places, so it is loaded here.
    void import('../../../shared/places.json').then((m) => (this.places = m.default as unknown as Places));
  }

  get districts(): Places[number][2] {
    return this.places.find(([code]) => code === this.profile?.state)?.[2] ?? [];
  }

  get taluks(): [number, string][] {
    return this.districts.find(([code]) => code === this.profile?.district)?.[2] ?? [];
  }

  chooseState(state: number): void {
    if (this.profile) Object.assign(this.profile, { state, district: 0, taluk: 0 });
  }

  chooseDistrict(district: number): void {
    if (this.profile) Object.assign(this.profile, { district, taluk: 0 });
  }

  /** Turning requests on gives the clinic its address; what is typed here stays. */
  ngOnChanges(changes: SimpleChanges): void {
    if (changes['listed'] && !changes['listed'].firstChange) void this.refreshLink();
  }

  ngOnDestroy(): void {
    finishPrint();
  }

  private async refreshLink(): Promise<void> {
    try {
      const { profile, siteUrl } = await this.cloud.getBookingProfile();
      this.siteUrl = siteUrl;
      if (this.profile) this.profile.slug = profile.slug;
      await this.draw(profile.slug);
    } catch {
      // The link already shown stays.
    }
  }

  async load(): Promise<void> {
    this.failed = '';
    try {
      const { profile, siteUrl } = await this.cloud.getBookingProfile();
      this.profile = profile;
      this.siteUrl = siteUrl;
      await this.draw(profile.slug);
    } catch (e) {
      this.failed = bookingErrorText(e);
    }
  }

  get link(): string {
    return this.siteUrl && this.slug ? `${this.siteUrl.replace(/\/+$/, '')}/${this.slug}` : '';
  }

  get shortLink(): string {
    return this.link.replace(/^https?:\/\//, '');
  }

  get shareLink(): string {
    return `https://wa.me/?text=${encodeURIComponent(`${this.profile?.name}: ${this.link}`)}`;
  }

  private async draw(slug: string): Promise<void> {
    this.slug = slug;
    if (!this.link) {
      this.qr = '';
      return;
    }
    const { default: QRCode } = await import('qrcode');
    this.qr = await QRCode.toDataURL(this.link, { width: 440, margin: 1 });
  }

  async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(this.link);
      this.toast.success(this.shortLink, 'Link copied');
    } catch {
      await this.dialog.open({ title: 'Could not copy', message: this.link, type: 'error' });
    }
  }

  async open(event: Event, url: string): Promise<void> {
    if (await openInBrowser(event, url)) return;
    await this.dialog.open({ title: 'Could not open the link', message: url, type: 'error' });
  }

  async save(): Promise<void> {
    if (!this.profile || this.saving) return;
    if (!this.profile.name.trim() || !this.profile.city.trim()) {
      await this.dialog.open({ title: 'Name and city needed', message: 'Patients find the clinic by its name and city.', type: 'error' });
      return;
    }
    if (this.profile.state && !this.profile.district) {
      await this.dialog.open({ title: 'District needed', message: 'Choose the district too, or leave the state empty.', type: 'error' });
      return;
    }
    this.saving = true;
    try {
      const { profile, listed } = await this.cloud.saveBookingProfile(this.profile);
      this.profile = profile;
      await this.draw(profile.slug);
      this.saved.emit(profile);
      this.toast.success(listed ? 'Patients see the change now.' : 'Patients see this once you turn on Taking requests.', 'Saved');
    } catch (e) {
      await this.dialog.open({ title: 'Not saved', message: bookingErrorText(e), type: 'error' });
    } finally {
      this.saving = false;
    }
  }

  /** Also for the browser's own Print command, not only the button. */
  @HostListener('window:beforeprint')
  prepare(): void {
    // Only while the page tab is the one shown.
    if (this.poster?.nativeElement.offsetParent) preparePrint(documentName('Booking-poster', this.profile?.name), this.poster.nativeElement);
  }

  print(): void {
    preparePrint(documentName('Booking-poster', this.profile?.name), this.poster?.nativeElement);
    window.print();
  }
}
