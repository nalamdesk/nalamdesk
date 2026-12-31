import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseService } from './DatabaseService';
import { AccessPolicy } from './AccessPolicy';
import { TestDatabase } from '../testing/TestDatabase';

describe('in-app notifications', () => {
    let db: TestDatabase;
    let service: DatabaseService;
    const request = (actor = 1, doctorId: number | null = 2) => service.createConsentRequest(
        { abhaAddress: 'meena@sbx', hiTypes: ['Prescription'], doctorId }, actor) as any;

    beforeEach(async () => {
        db = new TestDatabase();
        service = new DatabaseService();
        service.setDb(db);
        await service.migrate({ skipBackup: true });
        const roles: Record<number, string> = { 2: 'doctor', 3: 'nurse' };
        vi.spyOn(service, 'getFacilityRole').mockImplementation((id: number) => roles[id] ?? null);
    });

    afterEach(() => db.close());

    it('tells the sender and the named doctor once, each with their own unread mark', () => {
        const told = vi.fn();
        service.onNotification = told;
        const consent = request();
        service.updateConsentStatus(consent.id, 'granted');
        service.updateConsentStatus(consent.id, 'granted');
        expect(told).toHaveBeenCalledTimes(1);
        expect(service.getMyNotifications(1).unread).toBe(1);
        expect(service.getMyNotifications(2).items[0]).toMatchObject({ kind: 'consent-granted', abha_address: 'meena@sbx' });
        expect(service.getMyNotifications(3).items).toEqual([]);

        const mine = service.getMyNotifications(1).items[0];
        // Someone else cannot mark it read.
        service.markNotificationsRead(mine.id, 2);
        expect(service.getMyNotifications(1).unread).toBe(1);
        expect(service.markNotificationsRead(mine.id, 1).unread).toBe(0);
        expect(service.getMyNotifications(2).unread).toBe(1);
        expect(service.markNotificationsRead(null, 2).unread).toBe(0);
    });

    it('does not take a named doctor who is not a clinician here', () => {
        for (const id of [3, 99]) service.updateConsentStatus(request(1, id).id, 'granted');
        expect(service.getMyNotifications(3).items).toEqual([]);
        expect(service.getMyNotifications(99).items).toEqual([]);
        expect(service.getMyNotifications(1).unread).toBe(2);
    });

    it('announces arrived records once, and again only when new ones arrive', () => {
        const consent = request(1, null);
        service.updateConsentStatus(consent.id, 'granted');
        const push = (n: number) => service.storeFetchedRecord({ consentId: consent.id, bundleJson: JSON.stringify({ n }) });
        push(1);
        expect(service.markNotificationsRead(null, 1).unread).toBe(0);
        push(1);
        expect(service.getMyNotifications(1).unread).toBe(0);
        push(2);
        expect(service.getMyNotifications(1).unread).toBe(1);
        expect(service.getMyNotifications(1).items.map((n: any) => n.kind).sort()).toEqual(['consent-granted', 'records-arrived']);
    });

    it('reports refused and failed requests', () => {
        service.updateConsentStatus(request().id, 'denied');
        service.failConsentRequest(request().id, 'no');
        expect(service.getMyNotifications(2).items.map((n: any) => n.kind).sort()).toEqual(['consent-denied', 'consent-failed']);
    });

    it('lets any known role read its own, and no unknown one', () => {
        const policy = new AccessPolicy({ getRoles: () => [{ name: 'nurse', permissions: [] }] as any, getAllOverrides: () => [] });
        expect(policy.allows('nurse', 'getMyNotifications', 1)).toBe(true);
        expect(policy.allows('intruder', 'markNotificationsRead', 1)).toBe(false);
    });
});
