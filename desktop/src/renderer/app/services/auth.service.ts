import { Injectable, Optional } from '@angular/core';
import { ServerConnectionService } from './server-connection.service';
import { logoutLandingHref } from '../../../shared/hash-app-path';
import { clearAbhaDrafts } from '../patients/abha-draft.service';

/** What a server's refusal means to the person who asked. */
const ACCOUNT_REFUSALS: Readonly<Record<string, string>> = {
    INVALID_CREDENTIALS: 'That password is not correct.',
    PASSWORD_TOO_SHORT: 'That password is too short. Use at least 6 characters, or 12 for an administrator.',
    PASSWORD_UNCHANGED: 'The new password must be different from the old one.',
    TOO_MANY_ATTEMPTS: 'Too many wrong passwords. Try again in 15 minutes.',
    ACCESS_DENIED: 'That account is not active.'
};

export interface LoginOutcome {
    success: boolean;
    error?: string;
    pendingRecoveryCode?: string;
    /** The facility the session started in, and every facility the user may switch to (#195). */
    facilityId?: number;
    facilities?: FacilityGrant[];
}

@Injectable({
    providedIn: 'root'
})
export class AuthService {
    private tokenKey = 'nalamdesk_token';
    private userKey = 'nalamdesk_user';

    /**
     * The single-PC app keeps the signed-in user across reloads. Server
     * clients keep it per tab, next to that tab's session tokens, so one
     * tab signing in or out never changes another.
     */
    private get userStore(): Storage {
        return window.electron ? localStorage : sessionStorage;
    }

    constructor(@Optional() private server?: ServerConnectionService) { }

    async login(username: string, password: string): Promise<LoginOutcome> {
        if (window.electron) {
            try {
                const result = await window.electron.login({ username, password });
                if (result.success) {
                    this.setUser({ ...result.user, facilityId: result.facilityId });
                    return {
                        success: true,
                        pendingRecoveryCode: result.pendingRecoveryCode,
                        facilityId: result.facilityId,
                        facilities: result.facilities ?? []
                    };
                } else {
                    return { success: false, error: result.error };
                }
            } catch (e: any) {
                return { success: false, error: e.message };
            }
        }
        if (!this.server) return { success: false, error: 'Network Error' };
        try {
            const result = await this.server.login(username, password);
            if (!result.ok) return { success: false, error: result.error };
            this.setUser({ ...result.user, facilityId: result.facilityId });
            return { success: true, facilityId: result.facilityId, facilities: result.facilities ?? [] };
        } catch (e: any) {
            return { success: false, error: e?.message === 'SERVER_UNREACHABLE' ? 'Network Error' : e?.message };
        }
    }

    /** One click into the public demo clinic, as its doctor. */
    async startDemo(): Promise<LoginOutcome> {
        if (!this.server) return { success: false, error: 'Network Error' };
        try {
            const result = await this.server.startDemo();
            if (!result.ok) return { success: false, error: result.error };
            this.setUser({ ...result.user, facilityId: result.facilityId });
            return { success: true, facilityId: result.facilityId, facilities: result.facilities ?? [] };
        } catch {
            return { success: false, error: 'Network Error' };
        }
    }

    async checkSetup(): Promise<{ isSetup: boolean, hasRecovery: boolean, vaultState?: string, configVersion?: number }> {
        if (window.electron) {
            return await window.electron.checkSetup();
        } else {
            // Web: Check API
            // For now assume true or implement API endpoint
            return { isSetup: true, hasRecovery: false };
        }
    }

    async setup(data: any): Promise<{ success: boolean, recoveryCode?: string, error?: string }> {
        if (window.electron) {
            return await window.electron.setup(data);
        }
        return { success: false, error: 'Web setup not supported yet' };
    }

    async recover(data: { recoveryCode: string }): Promise<{ success: boolean, pendingRecoveryCode?: string, error?: string }> {
        if (window.electron) {
            return await window.electron.recover(data);
        }
        return { success: false, error: 'Web recovery not supported yet' };
    }

    async acknowledgeRecoveryCode(recoveryCode: string): Promise<{ success: boolean; error?: string }> {
        if (window.electron) return await window.electron.acknowledgeRecoveryCode(recoveryCode);
        return this.server ? this.accountCall('/api/admin/recovery-code/confirm', { recoveryCode }) : { success: false };
    }

    async regenerateRecoveryCode(password: string): Promise<{ success: boolean, recoveryCode?: string, error?: string }> {
        if (window.electron) {
            return await window.electron.regenerateRecoveryCode(password);
        }
        return this.accountCall('/api/admin/recovery-code', { password });
    }

    async changeLoginPassword(currentPassword: string, newPassword: string): Promise<{ success: boolean; error?: string }> {
        if (!window.electron) return this.accountCall('/api/auth/password', { currentPassword, newPassword });
        return window.electron.changeLoginPassword({ currentPassword, newPassword });
    }

    async resetUserPassword(
        targetUserId: number,
        currentAdminPassword: string,
        temporaryPassword: string
    ): Promise<{ success: boolean; error?: string }> {
        if (!window.electron) {
            return this.accountCall(`/api/admin/users/${targetUserId}/password`,
                { adminPassword: currentAdminPassword, temporaryPassword });
        }
        return window.electron.resetUserPassword({ targetUserId, currentAdminPassword, temporaryPassword });
    }

    async rotateDeviceEnvelope(currentPassword: string): Promise<{ success: boolean; error?: string }> {
        if (!window.electron) return { success: false, error: 'Not supported' };
        return window.electron.rotateDeviceEnvelope(currentPassword);
    }

    /** Account changes on NalamDesk Server, answered in the shape the desktop's IPC uses. */
    private async accountCall(path: string, payload: object): Promise<{ success: boolean; error?: string; recoveryCode?: string }> {
        if (!this.server) return { success: false, error: 'Not supported' };
        try {
            const body = await this.server.call<{ recoveryCode?: string }>('POST', path, payload);
            return { success: true, ...(body?.recoveryCode ? { recoveryCode: body.recoveryCode } : {}) };
        } catch (e: any) {
            return { success: false, error: ACCOUNT_REFUSALS[e?.message] ?? e?.message ?? 'Network Error' };
        }
    }

    /** The signed-in person replaced a temporary password. */
    passwordChanged(): void {
        const user = this.getUser();
        if (user) this.setUser({ ...user, password_reset_required: 0 });
    }

    async logout(navigate: (url: string) => void = (url) => { window.location.replace(url); }): Promise<void> {
        if (window.electron?.logout) {
            await window.electron.logout();
        } else {
            await this.server?.logout();
        }
        localStorage.removeItem(this.tokenKey);
        this.userStore.removeItem(this.userKey);
        // Sign-out only changes the hash, so what is in memory has to be dropped.
        clearAbhaDrafts();
        navigate(logoutLandingHref(window.location.href));
    }

    /** The server ended this session: forget the signed-in user here too. */
    forgetSession(): void {
        localStorage.removeItem(this.tokenKey);
        this.userStore.removeItem(this.userKey);
        clearAbhaDrafts();
    }

    getUser() {
        const u = this.userStore.getItem(this.userKey);
        return u ? JSON.parse(u) : null;
    }

    /** The session moved to another facility: the role there replaces the old one (#195). */
    applyFacility(facilityId: number, role: string): void {
        const user = this.getUser();
        if (!user) return;
        this.setUser({ ...user, facilityId, role });
    }

    private setUser(user: any) {
        const safeUser = {
            id: user?.id,
            username: user?.username,
            role: user?.role,
            name: user?.name,
            ...(user?.is_root ? { is_root: true } : {}),
            ...(Number(user?.facilityId) > 0 ? { facilityId: Number(user.facilityId) } : {}),
            ...(user?.specialty ? { specialty: user.specialty } : {}),
            ...(user?.license_number ? { license_number: user.license_number } : {}),
            ...(user?.password_reset_required !== undefined
                ? { password_reset_required: user.password_reset_required }
                : {})
        };
        this.userStore.setItem(this.userKey, JSON.stringify(safeUser));
    }

    isLoggedIn() {
        // A server client is signed in only while this tab holds a session.
        if (!window.electron && this.server && !this.server.signedIn) {
            this.forgetSession();
            return false;
        }
        return !!this.getUser();
    }
}
