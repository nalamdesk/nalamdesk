/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DataService } from './api.service';
import { AuthService } from './auth.service';

describe('DataService', () => {
    let service: DataService;
    let mockAuthService: any;

    beforeEach(() => {
        mockAuthService = {
            getToken: vi.fn(),
            getUser: vi.fn()
        };
        service = new DataService(mockAuthService, {} as any, {} as any);
        vi.restoreAllMocks();
    });

    afterEach(() => {
        delete (window as any).electron;
    });

    describe('invoke (Electron Mode)', () => {
        it('should call local electron db method', async () => {
            const mockFn = vi.fn().mockResolvedValue('success');
            (window as any).electron = {
                db: { testMethod: mockFn }
            };

            const result = await service.invoke('testMethod', 'arg1');
            expect(result).toBe('success');
            expect(mockFn).toHaveBeenCalledWith('arg1');
        });

        it('should throw if method not found locally', async () => {
            (window as any).electron = { db: {} };
            await expect(service.invoke('missing')).rejects.toThrow('Method missing not implemented locally');
        });
    });

    describe('invoke (server client)', () => {
        it('sends data calls through the server connection', async () => {
            const server = { invoke: vi.fn().mockResolvedValue({ lastInsertRowid: 1 }) };
            service = new DataService(mockAuthService, server as any, {} as any);
            await expect(service.invoke('addToQueue', { patientId: 42, priority: 2 })).resolves.toEqual({ lastInsertRowid: 1 });
            expect(server.invoke).toHaveBeenCalledWith('addToQueue', [{ patientId: 42, priority: 2 }]);
        });

        it('asks for the password a server wants before making an administrator, and sends it once', async () => {
            const server = {
                invoke: vi.fn().mockRejectedValueOnce(new Error('ADMIN_PASSWORD_REQUIRED')).mockResolvedValue({ changes: 1 })
            };
            const dialog = { askPassword: vi.fn().mockResolvedValue('my password') };
            service = new DataService(mockAuthService, server as any, dialog as any);

            await expect(service.invoke('saveUser', { role: 'admin' })).resolves.toEqual({ changes: 1 });
            expect(server.invoke).toHaveBeenLastCalledWith('saveUser', [{ role: 'admin', adminPassword: 'my password' }]);
        });

        it('saves nothing when the password is not given, and explains a wrong one', async () => {
            const server = { invoke: vi.fn().mockRejectedValue(new Error('ADMIN_PASSWORD_REQUIRED')) };
            const dialog = { askPassword: vi.fn().mockResolvedValue(null) };
            service = new DataService(mockAuthService, server as any, dialog as any);
            await expect(service.invoke('setOrgAdmin', { userId: 2, orgAdmin: true })).rejects.toThrow('Not saved.');
            expect(server.invoke).toHaveBeenCalledTimes(1);

            dialog.askPassword.mockResolvedValue('wrong');
            server.invoke.mockRejectedValueOnce(new Error('ADMIN_PASSWORD_REQUIRED')).mockRejectedValueOnce(new Error('INVALID_CREDENTIALS'));
            await expect(service.invoke('setOrgAdmin', { userId: 2, orgAdmin: true })).rejects.toThrow('That password is not correct.');
        });

        it('passes server errors on', async () => {
            const server = { invoke: vi.fn().mockRejectedValue(new Error('Server Boom')) };
            service = new DataService(mockAuthService, server as any, {} as any);
            await expect(service.invoke('crash')).rejects.toThrow('Server Boom');
        });
    });
});
