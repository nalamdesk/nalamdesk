import { Injectable } from '@angular/core';

/**
 * Lets the layout ask the open screen before something the router does not see
 * (logout, switching facility) takes its unsaved text away.
 */
@Injectable({ providedIn: 'root' })
export class UnsavedWorkService {
  private ask: (() => Promise<boolean>) | null = null;

  register(ask: () => Promise<boolean>): () => void {
    this.ask = ask;
    return () => {
      if (this.ask === ask) this.ask = null;
    };
  }

  confirmLeave(): Promise<boolean> {
    return this.ask ? this.ask() : Promise.resolve(true);
  }
}
