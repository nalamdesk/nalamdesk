import { Component, OnInit } from '@angular/core';
import { ServerConnectionService } from '../../../services/server-connection.service';

/** Says, on every page of the public demo clinic, that it is shared and short-lived. */
@Component({
    selector: 'app-demo-banner',
    standalone: true,
    template: `
    @if (server.demo()) {
      <div role="note" data-testid="demo-banner"
           class="bg-amber-100 text-amber-950 text-center text-sm font-medium px-4 py-1.5 border-b border-amber-300 print:hidden">
        Public demo. The sample records are made up, generated with AI, and not about any real person. Do not enter real patient details: everyone can see what you type, and it resets every hour.
      </div>
    }
  `
})
export class DemoBannerComponent implements OnInit {
    constructor(public server: ServerConnectionService) { }

    ngOnInit(): void {
        // Only a browser can be on the demo; the desktop app has no server to ask.
        if (!(globalThis as any).electron) void this.server.hello().catch(() => undefined);
    }
}
