import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { billingGuard } from './billing.guard';
import { AuthService } from '../services/auth.service';

describe('billingGuard', () => {
    let auth: any;
    let router: any;

    beforeEach(() => {
        auth = { isLoggedIn: vi.fn().mockReturnValue(true), getUser: vi.fn() };
        router = { createUrlTree: vi.fn((commands: any[]) => commands) };
        TestBed.configureTestingModule({
            providers: [{ provide: AuthService, useValue: auth }, { provide: Router, useValue: router }]
        });
    });

    const enter = () => TestBed.runInInjectionContext(() => billingGuard({} as any, {} as any));

    it('lets in the roles that can bill', () => {
        for (const role of ['admin', 'doctor', 'receptionist']) {
            auth.getUser.mockReturnValue({ role });
            expect(enter(), role).toBe(true);
        }
    });

    it('sends nurses and signed-out users to the dashboard', () => {
        auth.getUser.mockReturnValue({ role: 'nurse' });
        expect(enter()).toEqual(['/dashboard']);
        auth.isLoggedIn.mockReturnValue(false);
        auth.getUser.mockReturnValue({ role: 'admin' });
        expect(enter()).toEqual(['/dashboard']);
    });
});
