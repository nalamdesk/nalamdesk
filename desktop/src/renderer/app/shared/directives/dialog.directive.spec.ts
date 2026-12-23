/** @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DialogDirective } from './dialog.directive';
import { DialogService } from '../services/dialog.service';

const providers = new Map<any, any>();
vi.mock('@angular/core', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@angular/core')>()),
    inject: (token: any) => providers.get(token) ?? (token?.name === 'ElementRef' ? providers.get('host') : null)
}));

describe('DialogDirective', () => {
    let opener: HTMLButtonElement;
    let ask: ReturnType<typeof vi.fn>;
    const open: DialogDirective[] = [];

    const press = (key: string, shiftKey = false) => {
        const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
        (document.activeElement ?? document.body).dispatchEvent(event);
        return event;
    };
    const focused = () => (document.activeElement as HTMLElement)?.id;

    function show(html: string, setUp: (dialog: DialogDirective) => void = () => undefined) {
        const host = document.createElement('div');
        host.innerHTML = html;
        document.body.appendChild(host);
        providers.set('host', { nativeElement: host });
        const dialog = new DialogDirective();
        const closed = vi.fn();
        dialog.appDialogClose.subscribe(closed);
        setUp(dialog);
        dialog.ngOnInit();
        dialog.ngAfterViewInit();
        vi.runAllTimers();
        open.push(dialog);
        const close = () => {
            open.splice(open.indexOf(dialog), 1);
            dialog.ngOnDestroy();
            host.remove();
            vi.runAllTimers();
        };
        return { host, dialog, closed, close };
    }

    const FORM = '<h2>Vitals</h2><button id="x">x</button><input id="a"><button id="unit" data-tab-late>kg</button>'
        + '<input id="b"><button id="cancel">Cancel</button><button id="save" disabled>Save</button>';

    beforeEach(() => {
        vi.useFakeTimers();
        document.body.innerHTML = '<button id="opener">Open</button>';
        opener = document.getElementById('opener') as HTMLButtonElement;
        opener.focus();
        ask = vi.fn().mockResolvedValue(true);
        providers.set(DialogService, { open: ask });
    });

    afterEach(() => {
        for (const dialog of [...open]) dialog.ngOnDestroy();
        open.length = 0;
        vi.runAllTimers();
        vi.useRealTimers();
    });

    it('is announced by its heading and starts at the first field', () => {
        const { host } = show(FORM);

        expect(host.getAttribute('role')).toBe('dialog');
        expect(host.getAttribute('aria-modal')).toBe('true');
        expect(document.getElementById(host.getAttribute('aria-labelledby')!)?.textContent).toBe('Vitals');
        expect(focused()).toBe('a');
    });

    it('starts at the marked button when asked to', () => {
        show('<button id="x">x</button><button id="stay" data-dialog-initial>Stay</button>');
        expect(focused()).toBe('stay');
    });

    it('keeps Tab inside, with the unit switches after the last field', () => {
        show(FORM);
        const order = ['a'];
        for (let i = 0; i < 5; i++) {
            press('Tab');
            order.push(focused());
        }
        expect(order).toEqual(['a', 'b', 'unit', 'cancel', 'x', 'a']);
        press('Tab', true);
        expect(focused()).toBe('x');
    });

    it('brings Tab back when the focus is outside', () => {
        show('<input id="a"><input id="b">');
        opener.focus();
        press('Tab');
        expect(focused()).toBe('a');
    });

    it('closes on Escape and gives the focus back to what opened it', () => {
        const { closed, close } = show(FORM);
        expect(press('Escape').defaultPrevented).toBe(true);
        expect(closed).toHaveBeenCalledTimes(1);
        expect(ask).not.toHaveBeenCalled();
        close();
        expect(focused()).toBe('opener');
    });

    it('leaves Escape alone when something inside has used it', () => {
        const { host, closed } = show(FORM);
        host.querySelector('#a')!.addEventListener('keydown', event => event.preventDefault());
        press('Escape');
        expect(closed).not.toHaveBeenCalled();
    });

    it('asks before discarding typed text', async () => {
        const { host, closed, dialog } = show(FORM);
        const input = host.querySelector<HTMLInputElement>('#a')!;
        input.value = '120';
        ask.mockResolvedValueOnce(false);

        await dialog.requestClose();
        expect(ask).toHaveBeenCalledTimes(1);
        expect(closed).not.toHaveBeenCalled();

        await dialog.requestClose();
        expect(closed).toHaveBeenCalledTimes(1);
    });

    it('does not ask when the typing was undone', async () => {
        const { host, closed, dialog } = show(FORM);
        const input = host.querySelector<HTMLInputElement>('#a')!;
        input.value = '1';
        input.value = '';
        await dialog.requestClose();
        expect(ask).not.toHaveBeenCalled();
        expect(closed).toHaveBeenCalled();
    });

    it('closes without asking where the dialog says so, as the allergy alert does', () => {
        const { host, closed } = show('<textarea id="reason"></textarea><button id="cancel">Cancel</button>',
            dialog => { dialog.confirmDiscard = false; });
        host.querySelector('textarea')!.value = 'Tolerated before';

        press('Enter');
        host.click();
        expect(closed).not.toHaveBeenCalled();
        press('Escape');
        expect(closed).toHaveBeenCalledTimes(1);
        expect(ask).not.toHaveBeenCalled();
    });

    it('closes only the top dialog, and returns to the one below', () => {
        const below = show('<input id="a"><button id="more">More</button>');
        document.getElementById('more')!.focus();
        const above = show('<button id="ok">OK</button>');
        expect(focused()).toBe('ok');

        press('Tab');
        expect(focused()).toBe('ok');
        press('Escape');
        expect(above.closed).toHaveBeenCalledTimes(1);
        expect(below.closed).not.toHaveBeenCalled();

        above.close();
        expect(focused()).toBe('more');
        press('Escape');
        expect(below.closed).toHaveBeenCalledTimes(1);
    });

    it('holds the scrolling page still and lets it go again', () => {
        const page = document.createElement('main');
        page.style.overflowY = 'auto';
        Object.defineProperty(page, 'scrollHeight', { value: 2000 });
        Object.defineProperty(page, 'clientHeight', { value: 500 });
        document.body.appendChild(page);
        const host = document.createElement('div');
        page.appendChild(host);
        providers.set('host', { nativeElement: host });
        const dialog = new DialogDirective();
        dialog.ngOnInit();
        dialog.ngAfterViewInit();
        vi.runAllTimers();
        expect(page.style.overflow).toBe('hidden');

        const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true });
        host.dispatchEvent(wheel);
        expect(wheel.defaultPrevented).toBe(true);

        dialog.ngOnDestroy();
        expect(page.style.overflow).toBe('');
    });
});
