import { Injectable } from '@angular/core';
import { AuthService } from './auth.service';
import { ServerConnectionService } from './server-connection.service';
import { DialogService } from '../shared/services/dialog.service';

/** Changes a server asks the admin's password for when they make an administrator. */
const ADMIN_GRANT_METHODS: ReadonlySet<string> = new Set(['saveUser', 'setOrgAdmin']);

const ADMIN_GRANT_REFUSALS: Readonly<Record<string, string>> = {
    INVALID_CREDENTIALS: 'That password is not correct.',
    PASSWORD_TOO_SHORT: "An administrator's password needs at least 12 characters.",
    TOO_MANY_ATTEMPTS: 'Too many wrong passwords. Try again in 15 minutes.'
};

@Injectable({
    providedIn: 'root'
})
export class DataService {

    constructor(private auth: AuthService, private server: ServerConnectionService, private dialog: DialogService) { }

    async invoke<T = any>(method: string, ...args: any[]): Promise<T> {
        if (window.electron) {
            return this.invokeLocal<T>(method, args);
        }
        return this.invokeRemote<T>(method, args);
    }

    private async invokeLocal<T>(method: string, args: any[]): Promise<T> {
        const db = (window.electron.db as any);
        const cloud = (window.electron.cloud as any);

        if (db && db[method]) {
            return await db[method](...args);
        }

        if (method.startsWith('cloud:') && cloud) {
            const pureMethod = method.replace('cloud:', '');
            if (cloud[pureMethod]) {
                return await cloud[pureMethod](...args);
            }
        }

        console.error(`Method ${method} not found in local bridge`);
        throw new Error(`Method ${method} not implemented locally`);
    }

    private invokeRemote<T>(method: string, args: any[]): Promise<T> {
        // Browser client and the app in client mode (#194): tokens, refresh,
        // the handshake and reconnects live in the server connection.
        const sent = this.server.invoke<T>(method, args);
        return ADMIN_GRANT_METHODS.has(method) ? sent.catch((error) => this.confirmAdminGrant<T>(error, method, args)) : sent;
    }

    /** Sends a refused change again with the password the server asked for. */
    private async confirmAdminGrant<T>(error: unknown, method: string, args: any[]): Promise<T> {
        const explain = (refusal: unknown) => {
            const message = ADMIN_GRANT_REFUSALS[(refusal as Error)?.message];
            return message ? new Error(message) : refusal;
        };
        if ((error as Error)?.message !== 'ADMIN_PASSWORD_REQUIRED') throw explain(error);
        const adminPassword = await this.dialog.askPassword({
            title: 'Make an administrator?',
            message: 'An administrator can see and change everything. Enter your own password to continue.',
            passwordLabel: 'Your password'
        });
        if (!adminPassword) throw new Error('Not saved. Your password is needed to make an administrator.');
        const [input, ...rest] = args;
        try {
            return await this.server.invoke<T>(method, [{ ...input, adminPassword }, ...rest]);
        } catch (refusal) {
            throw explain(refusal);
        }
    }
}
