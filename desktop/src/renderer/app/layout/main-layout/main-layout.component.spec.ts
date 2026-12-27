import { isPhone } from '../../shared/phone';
import { MainLayoutComponent } from './main-layout.component';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { Subject } from 'rxjs';
import { NavigationStart, NavigationEnd } from '@angular/router';

describe('MainLayoutComponent', () => {
    let component: MainLayoutComponent;
    let mockAuthService: any;
    let mockRouter: any;
    let mockDialogService: any;
    let mockNgZone: any;
    let mockRuntimeService: any;

    beforeEach(() => {
        mockAuthService = {
            logout: vi.fn().mockResolvedValue(undefined),
            getUser: vi.fn().mockReturnValue({ name: 'Dr. Test', role: 'doctor' })
        };

        mockRouter = {
            navigate: vi.fn(),
            url: '/dashboard',
            events: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) }
        };

        mockDialogService = {
            options: vi.fn().mockReturnValue({ type: 'info' }), // Signal mock is a function
            isOpen: vi.fn().mockReturnValue(false),
            close: vi.fn(),
            confirm: vi.fn()
        };

        mockNgZone = { run: vi.fn((fn) => fn()) };
        mockRuntimeService = {
            init: vi.fn().mockResolvedValue(undefined),
            lanAccessUrl: '',
        };

        component = new MainLayoutComponent(
            mockRouter,
            mockDialogService,
            mockAuthService,
            mockNgZone,
            mockRuntimeService
        );
    });

    it('should create', () => {
        expect(component).toBeTruthy();
    });

    it('should have user details', () => {
        expect(component.currentUser.name).toBe('Dr. Test');
    });

    it('should close drawer if open', () => {
        // Mock ElementRef for drawerCheckbox
        const mockCheckbox = {
            nativeElement: { checked: true }
        };
        component.drawerCheckbox = mockCheckbox as any;

        component.closeDrawer();

        expect(mockCheckbox.nativeElement.checked).toBe(false);
    });

    it('should logout', async () => {
        await component.logout();
        expect(mockAuthService.logout).toHaveBeenCalled();
        expect(mockRouter.navigate).not.toHaveBeenCalled();
    });

    it('swallows logout rejection without navigating or clearing session', async () => {
        mockAuthService.logout.mockRejectedValue(new Error('IPC Error'));
        localStorage.setItem('nalamdesk_user', JSON.stringify({ id: 1, name: 'Dr. Test' }));
        localStorage.setItem('nalamdesk_token', 'test-token');
        await expect(component.logout()).resolves.toBeUndefined();
        expect(mockAuthService.logout).toHaveBeenCalled();
        expect(mockRouter.navigate).not.toHaveBeenCalled();
        expect(localStorage.getItem('nalamdesk_user')).toBeTruthy();
        expect(localStorage.getItem('nalamdesk_token')).toBe('test-token');
    });

    it('clears the shell error when a child route starts', () => {
        const events = new Subject();
        mockRouter.events = events;
        const layout = new MainLayoutComponent(
            mockRouter,
            mockDialogService,
            mockAuthService,
            mockNgZone,
            mockRuntimeService
        );
        layout.ngOnInit();
        events.next(new NavigationStart(1, '/visits'));
        expect(mockDialogService.close).toHaveBeenCalled();
        mockDialogService.close.mockClear();
        events.next(new NavigationEnd(1, '/visits', '/visits'));
        expect(mockDialogService.close).not.toHaveBeenCalled();
        layout.ngOnDestroy();
    });

    it('reflects the live queue count from the badge service', async () => {
        const mockCount = { count: () => 3, refresh: vi.fn().mockResolvedValue(undefined) };
        const layout = new MainLayoutComponent(
            mockRouter,
            mockDialogService,
            mockAuthService,
            mockNgZone,
            mockRuntimeService,
            undefined,
            undefined,
            mockCount as any
        );
        expect(layout.queueCount).toBe(3);
        layout.ngOnInit();
        expect(mockCount.refresh).toHaveBeenCalled();
        layout.ngOnDestroy();
    });

    it('shows zero badge without the service', () => {
        expect(component.queueCount).toBe(0);
    });

    it('relaunches the product tour from the user menu', () => {
        const tours = { start: vi.fn() };
        const layout = new MainLayoutComponent(
            mockRouter,
            mockDialogService,
            mockAuthService,
            mockNgZone,
            mockRuntimeService,
            tours as any
        );
        layout.retakeTour();
        expect(tours.start).toHaveBeenCalledWith('doctor');
    });

    it('records the attending reason typed in the picker', () => {
        const pick = { reasonInput: { set: vi.fn() }, reasonError: { set: vi.fn() } };
        const layout = new MainLayoutComponent(
            mockRouter,
            mockDialogService,
            mockAuthService,
            mockNgZone,
            mockRuntimeService,
            undefined,
            pick as any
        );
        layout.onAttendingReasonInput({ target: { value: 'Covering night shift' } } as any);
        expect(pick.reasonInput.set).toHaveBeenCalledWith('Covering night shift');
        expect(pick.reasonError.set).toHaveBeenCalledWith(false);
    });

    it('returns zero queue count when the badge service throws', () => {
        const bad = { count: () => { throw new Error('down'); }, refresh: vi.fn() };
        const layout = new MainLayoutComponent(
            mockRouter, mockDialogService, mockAuthService, mockNgZone,
            mockRuntimeService, undefined, undefined, bad as any
        );
        expect(layout.queueCount).toBe(0);
    });

    it('initializes runtime and refreshes on navigation end', async () => {
        const events = new Subject();
        mockRouter.events = events;
        (globalThis as any).electron = {};
        const runtime = { init: vi.fn(async () => undefined), lanAccessUrl: '' };
        const count = { count: () => 0, refresh: vi.fn(async () => undefined) };
        const layout = new MainLayoutComponent(
            mockRouter, mockDialogService, mockAuthService, mockNgZone,
            runtime as any, undefined, undefined, count as any
        );
        layout.ngOnInit();
        expect(runtime.init).toHaveBeenCalled();
        events.next(new NavigationEnd(1, '/queue', '/queue'));
        await Promise.resolve();
        expect(count.refresh).toHaveBeenCalledTimes(2);
        layout.ngOnDestroy();
        delete (globalThis as any).electron;
    });

    it('copies the LAN URL through electron IPC or the web clipboard', async () => {
        mockRuntimeService.lanAccessUrl = 'http://192.168.1.10:3002';
        const writeText = vi.fn(async () => undefined);
        (globalThis as any).electron = { clipboard: { writeText } };
        component.copyIp();
        await Promise.resolve();
        expect(writeText).toHaveBeenCalledWith('http://192.168.1.10:3002');
        expect(component.isCopied).toBe(true);
        delete (globalThis as any).electron;

        const webWrite = vi.fn(async () => undefined);
        (navigator as any).clipboard = { writeText: webWrite };
        component.isCopied = false;
        component.copyIp();
        await Promise.resolve();
        expect(webWrite).toHaveBeenCalled();
        delete (navigator as any).clipboard;

        mockRuntimeService.lanAccessUrl = '';
        component.copyIp();
    });

    it('logs web clipboard failures', async () => {
        mockRuntimeService.lanAccessUrl = 'http://x:3002';
        const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        (navigator as any).clipboard = { writeText: vi.fn(async () => { throw new Error('denied'); }) };
        delete (globalThis as any).electron;
        component.copyIp();
        await new Promise((r) => setTimeout(r, 0));
        expect(error).toHaveBeenCalledWith('Copy failed:', expect.any(Error));
        delete (navigator as any).clipboard;
        mockRuntimeService.lanAccessUrl = '';
    });

    it('derives route names and user initials', () => {
        mockRouter.url = '/';
        expect(component.currentRouteName).toBe('Dashboard');
        mockRouter.url = '/patients';
        expect(component.currentRouteName).toBe('Patients');
        mockRouter.url = '/online-booking?date=2026-11-25';
        expect(component.currentRouteName).toBe('Online Booking');

        component.currentUser = null;
        expect(component.getUserInitials()).toBe('U');
        component.currentUser = { name: 'Amy' };
        expect(component.getUserInitials()).toBe('AM');
        component.currentUser = { name: 'Amy Pond' };
        expect(component.getUserInitials()).toBe('AP');
    });

    it('tolerates a missing drawer checkbox on close', () => {
        component.drawerCheckbox = undefined as any;
        expect(() => component.closeDrawer()).not.toThrow();
    });
    describe('keyboard shortcuts', () => {
        const press = (over: any) => {
            const event = { key: '', code: '', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, repeat: false,
                target: document.body, preventDefault: vi.fn(), ...over };
            component.onShortcut(event as any);
            return event;
        };

        beforeEach(() => {
            component.currentUser = { id: 1, role: 'receptionist', name: 'Desk' };
            mockRouter.navigate.mockClear();
        });

        it('opens a new registration and jumps between modules', () => {
            const e = press({ altKey: true, code: 'KeyN' });
            expect(e.preventDefault).toHaveBeenCalled();
            expect(mockRouter.navigate).toHaveBeenCalledWith(['/patients'], { queryParams: { new: expect.any(String) } });
            press({ altKey: true, code: 'KeyQ' });
            expect(mockRouter.navigate).toHaveBeenLastCalledWith(['/queue'], undefined);
        });

        it('toggles the help list with ? and closes it with Escape', () => {
            press({ key: '?' });
            expect(component.showShortcuts).toBe(true);
            press({ key: 'Escape' });
            expect(component.showShortcuts).toBe(false);
        });

        it('does nothing before sign-in or while a dialog is open', () => {
            component.currentUser = null;
            press({ altKey: true, code: 'KeyQ' });
            expect(mockRouter.navigate).not.toHaveBeenCalled();

            component.currentUser = { id: 1, role: 'receptionist', name: 'Desk' };
            const dialog = document.createElement('div');
            dialog.setAttribute('aria-modal', 'true');
            document.body.appendChild(dialog);
            try {
                press({ altKey: true, code: 'KeyQ' });
                expect(mockRouter.navigate).not.toHaveBeenCalled();
            } finally {
                dialog.remove();
            }
        });
    });

    it('shows the phone tab bar except in a consultation', () => {
        expect(component.showBottomNav).toBe(true);
        mockRouter.url = '/visit/4';
        expect(component.showBottomNav).toBe(false);
        mockRouter.url = '/visits';
        expect(component.showBottomNav).toBe(true);
    });

    it('hides the tab bar while the keyboard is up, and keeps it for other controls', () => {
        vi.useFakeTimers();
        const input = Object.assign(document.createElement('input'), { type: 'text' });
        const next = document.createElement('textarea');
        const checkbox = Object.assign(document.createElement('input'), { type: 'checkbox' });
        document.body.append(input, next, checkbox);
        const leave = () => { component.onFocusOut(); vi.runAllTimers(); };

        input.focus();
        component.onFocusIn({ target: input } as unknown as Event);
        expect(component.showBottomNav).toBe(false);
        // Focus is read after it settles, whatever the event said was next.
        next.focus();
        leave();
        expect(component.showBottomNav).toBe(false);
        // The focused field goes away, as when its dialog closes.
        next.remove();
        leave();
        expect(component.showBottomNav).toBe(true);
        component.onFocusIn({ target: checkbox } as unknown as Event);
        expect(component.showBottomNav).toBe(true);

        input.remove();
        checkbox.remove();
        vi.useRealTimers();
    });

    it('closes an open side menu on Escape', () => {
        component.drawerCheckbox = { nativeElement: { checked: true } } as any;
        component.onDrawerToggle(true);
        component.onShortcut({ key: 'Escape', preventDefault: vi.fn() } as unknown as KeyboardEvent);
        expect([component.drawerCheckbox.nativeElement.checked, component.menuOpen]).toEqual([false, false]);
    });

    it('leaves the shared header off phone pages that have their own heading', () => {
        const on = (url: string, phone: boolean) => {
            mockRouter.url = url;
            isPhone.set(phone);
            return component.ownHeading;
        };
        expect(on('/patients/4', true)).toBe(true);
        expect(on('/more', true)).toBe(true);
        expect(on('/settings', true)).toBe(false);
        expect(on('/queue-history', true)).toBe(false);
        expect(on('/queue', false)).toBe(false);
        isPhone.set(false);
    });
});
