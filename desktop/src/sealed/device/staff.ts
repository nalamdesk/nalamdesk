/**
 * Staff on a sealed device: signing in against the accounts in the records, and
 * the same role rules the server applies. The device holds every record, so
 * these are kept by the app and not by the service.
 */
import { AccessPolicy } from '../../main/services/AccessPolicy';
import type { DatabaseService } from '../../main/services/DatabaseService';
import { chooseFacility } from '../../main/services/FacilitySession';
import { ALLOWED_IPC_METHODS } from '../../shared/access';
import { invokeDbMethod } from '../../shared/ipc-db-args';
import type { SealedDevice } from './sealed-device';

/** As the server asks: longer for the people who manage everything. */
export const MIN_PASSWORD = { admin: 12, staff: 6 };

export interface SignedIn {
    userId: number;
    facilityId: number;
    name: string;
    role: string;
}

export type SignIn = { staff: SignedIn } | { mustChangePassword: true };

type Verify = (hash: string, password: string) => Promise<boolean>;

export function assertPassword(role: string, password: unknown) {
    const length = role === 'admin' ? MIN_PASSWORD.admin : MIN_PASSWORD.staff;
    if (typeof password !== 'string' || password.length < length) {
        throw new Error(`Use a password of at least ${length} characters`);
    }
}

function activeUser(records: DatabaseService, username: string): any {
    const user: any = records.getUserByUsername(username);
    if (!user || user.active === 0) throw new Error(`There is no account ${username}`);
    return user;
}

export class StaffSession {
    private who: { userId: number; facilityId: number } | null = null;
    private policy: AccessPolicy | null = null;

    constructor(private readonly device: SealedDevice, private readonly verify: Verify) { }

    /** With `newPassword` when the account was given a temporary one. */
    async signIn(username: string, password: string, newPassword?: string): Promise<SignIn> {
        this.signOut();
        const result = await this.device.run(async (records): Promise<SignIn> => {
            const user: any = records.getUserByUsername(username);
            if (!user || user.active === 0 || !await this.verify(user.password, password)) {
                throw new Error('Wrong username or password');
            }
            const facility = chooseFacility(records.getUserFacilities(user.id), undefined);
            if (!facility) throw new Error('This account has no access');
            if (user.password_reset_required) {
                if (newPassword === undefined) return { mustChangePassword: true };
                assertPassword(facility.role, newPassword);
                if (newPassword === password) throw new Error('Choose a password different from the temporary one');
                await records.setOwnPassword(user.id, newPassword);
            }
            return { staff: { userId: Number(user.id), facilityId: facility.id, name: user.name, role: facility.role } };
        });
        if ('staff' in result) {
            const { userId, facilityId } = result.staff;
            this.who = { userId, facilityId };
            // Signing in reads only, so it works without the service; the note of it may not.
            await this.device.run((records) => records.logAudit('LOGIN', 'users', userId, userId, 'Signed in'))
                .catch((error) => console.warn('[sealed] the sign-in was not recorded', error));
        }
        return result;
    }

    signOut() {
        this.who = null;
    }

    /** An administrator gives someone who forgot theirs a temporary password. */
    async resetPassword(username: string, temporary: string): Promise<void> {
        await this.device.run(async (records) => {
            if (this.roleIn(records) !== 'admin') throw new Error('Only an administrator can do that');
            const { userId } = this.who!;
            const user = activeUser(records, username);
            if (Number(user.id) === userId) throw new Error('This is your own account');
            assertPassword(Number(user.org_admin) === 1 ? 'admin' : 'staff', temporary);
            await records.setTemporaryPassword(user.id, temporary);
            records.logAudit('PASSWORD_RESET', 'users', user.id, userId, `Reset the password of ${user.username}`);
        });
    }

    /**
     * For an administrator who forgot theirs. Nobody is signed in, so the
     * caller must first have checked the clinic's recovery code.
     */
    async replaceAdminPassword(username: string, password: string): Promise<void> {
        this.signOut();
        assertPassword('admin', password);
        await this.device.run(async (records) => {
            const user = activeUser(records, username);
            if (Number(user.org_admin) !== 1) throw new Error('That account is not an administrator');
            await records.setOwnPassword(user.id, password);
            records.logAudit('PASSWORD_RESET', 'users', user.id, user.id, 'Replaced with the recovery code');
        });
    }

    /** The role now, so that a change made on another device counts at once. */
    private roleIn(records: DatabaseService): string {
        const role = this.who && records.getFacilityRole(this.who.userId, this.who.facilityId);
        if (!role) throw new Error('Sign in first');
        return role;
    }

    async role(): Promise<string> {
        return this.device.run((records) => this.roleIn(records));
    }

    async requireAdmin() {
        if (await this.role() !== 'admin') throw new Error('Only an administrator can do that');
    }

    /** One of the records methods, if this person's role allows it. */
    call(method: string, args: unknown[]): Promise<unknown> {
        return this.device.run((records) => {
            const role = this.roleIn(records);
            const { userId } = this.who!;
            this.policy ??= new AccessPolicy({
                getRoles: () => records.getAllRoles(),
                getAllOverrides: () => records.getAllOverrides() as any
            });
            if (!ALLOWED_IPC_METHODS.includes(method) || !this.policy.allows(role, method, userId)) {
                throw new Error('Your role does not allow that');
            }
            const input = args[0] as any;
            if (method === 'saveUser' && !input?.id) assertPassword(String(input?.role).toLowerCase(), input?.password);
            // These take who is acting from the session, never from the page.
            const given = method === 'saveUser' || method === 'deleteUser' ? [args[0], userId] : args;
            return invokeDbMethod(records, method, given, this.who!);
        });
    }
}
