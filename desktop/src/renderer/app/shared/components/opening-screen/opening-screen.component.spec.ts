/** @vitest-environment jsdom */
import '@angular/compiler';
import { TestBed } from '@angular/core/testing';
import { NavigationCancel, NavigationCancellationCode, NavigationEnd, NavigationError, Router } from '@angular/router';
import { Subject } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { OpeningScreenComponent } from './opening-screen.component';

describe('OpeningScreenComponent', () => {
    function make() {
        const events = new Subject<any>();
        TestBed.configureTestingModule({ providers: [{ provide: Router, useValue: { events } }] });
        const component = TestBed.runInInjectionContext(() => new OpeningScreenComponent());
        return { component, events };
    }

    it('stays until a screen has arrived, across a guard that sends on', () => {
        const { component, events } = make();
        expect(component.arrived()).toBe(false);
        events.next(new NavigationCancel(1, '/', 'redirect', NavigationCancellationCode.Redirect));
        expect(component.arrived()).toBe(false);
        events.next(new NavigationEnd(2, '/', '/'));
        expect(component.arrived()).toBe(true);
    });

    it('stops covering the window when the first navigation fails', () => {
        const { component, events } = make();
        events.next(new NavigationError(1, '/', new Error('boom')));
        expect(component.arrived()).toBe(true);
    });
});
