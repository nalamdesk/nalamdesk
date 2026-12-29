import { Component, Input } from '@angular/core';
import { TranslatePipe } from '../../../i18n/t.pipe';

/** Grey lines where a list will be, so that a screen still loading is never read as an empty one. */
@Component({
  selector: 'app-loading-rows',
  standalone: true,
  imports: [TranslatePipe],
  host: { class: 'block', 'data-testid': 'loading' },
  template: `
    <div role="status" class="animate-pulse space-y-3 motion-reduce:animate-none">
      <span class="sr-only">{{ 'Loading…' | t }}</span>
      @for (width of widths; track $index) {
        <div class="h-4 rounded bg-gray-200" [class]="width"></div>
      }
    </div>
  `
})
export class LoadingRowsComponent {
  widths = ['w-full', 'w-4/5', 'w-3/5'];
  @Input() set rows(count: number) {
    this.widths = Array.from({ length: count }, (_, i) => ['w-full', 'w-4/5', 'w-3/5'][i % 3]);
  }
}

/** The same where a number or a few words will be. Takes the colour and size of the text around it. */
@Component({
  selector: 'app-loading-value',
  standalone: true,
  imports: [TranslatePipe],
  host: { 'data-testid': 'loading' },
  template: `<span class="inline-block h-[0.8em] w-[2.5ch] animate-pulse rounded bg-current opacity-20 motion-reduce:animate-none" aria-hidden="true"></span><span class="sr-only">{{ 'Loading…' | t }}</span>`
})
export class LoadingValueComponent { }
