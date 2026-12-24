import { fakeAccountsTable, PLANS, PlanStore, type Account } from '@nalamdesk/cloud-shared';
import { describe, expect, it } from 'vitest';
import { planCommand } from '../scripts/planCommands.js';
import { keyPair, NOW, setup } from './helpers.js';

const DAY = 86_400_000;
const file = (text: string) => Buffer.from(text);

const account = (backupIds: string[], extra: Partial<Account> = {}): Account => ({
    accountId: 'acc_1', members: backupIds.map((id) => ({ kind: 'backup' as const, id })), version: 1, updatedAt: NOW,
    plan: 'starter', status: 'active', source: 'manual', ...extra
});

async function clinic(cloud: ReturnType<typeof setup>) {
    const restore = keyPair(), upload = keyPair();
    await cloud.enrol(restore, upload, { ip: `10.0.${cloud.store.clinics.size}.1` });
    return { restore, upload, backupId: await cloud.approve(restore) };
}

describe('backup under cloud plans (#403)', () => {
    it('refuses uploads on Free once enforced', async () => {
        const cloud = setup({ floor: 'free' });
        const { upload } = await clinic(cloud);
        const refused = await cloud.upload(upload, file('v1'));
        expect(refused).toMatchObject({ status: 402, body: { error: 'plan_required' } });
    });

    it('allows the plan\'s uploads a day, more after an upgrade', async () => {
        const cloud = setup({ floor: 'free' });
        const { upload, backupId } = await clinic(cloud);
        cloud.accounts.set(backupId, account([backupId]));
        for (let i = 0; i < PLANS.starter.backupUploadsPerDay; i++) expect((await cloud.upload(upload, file(`v${i}`))).status).toBe(200);
        expect((await cloud.upload(upload, file('one more'))).body).toEqual({ error: 'daily_limit' });
        cloud.accounts.set(backupId, account([backupId], { plan: 'pro' }));
        cloud.clock.now += 30_000; // the account is read again
        expect((await cloud.upload(upload, file('upgraded'))).status).toBe(200);
    });

    it('does not reset the day when a folder joins an account, and counts the others on it', async () => {
        const cloud = setup({ floor: 'free' });
        const first = await clinic(cloud);
        const second = await clinic(cloud);
        cloud.accounts.set(first.backupId, account([first.backupId]));
        for (let i = 0; i < PLANS.starter.backupUploadsPerDay; i++) expect((await cloud.upload(first.upload, file(`v${i}`))).status).toBe(200);
        const both = account([first.backupId, second.backupId]);
        cloud.accounts.set(first.backupId, both);
        cloud.accounts.set(second.backupId, both);
        cloud.clock.now += 30_000;
        expect((await cloud.upload(second.upload, file('second'))).body).toEqual({ error: 'daily_limit' });
    });

    it('adds one upload at a time to an account', async () => {
        const cloud = setup();
        const { upload, backupId } = await clinic(cloud);
        const link = await cloud.startUpload(upload, file('v1'));
        await cloud.storage.handle('PUT', link.body.url, file('v1'));
        expect(await cloud.store.lock(backupId, 30)).toBe(true);
        expect(await cloud.complete(upload, link.body.uploadId)).toMatchObject({ status: 503, body: { error: 'busy' } });
        await cloud.store.unlock(backupId);
        expect((await cloud.complete(upload, link.body.uploadId)).status).toBe(200);
        expect(await cloud.store.lock(backupId, 30)).toBe(true); // released after the upload
    });

    it('keeps stored copies listed and downloadable after the plan lapses', async () => {
        const cloud = setup({ floor: 'free' });
        const { restore, upload, backupId } = await clinic(cloud);
        cloud.accounts.set(backupId, account([backupId], { periodEnd: NOW + DAY }));
        expect((await cloud.upload(upload, file('kept'))).status).toBe(200);
        cloud.clock.now = NOW + 2 * DAY;
        expect((await cloud.upload(upload, file('late'))).status).toBe(402);
        const listed = await cloud.call(restore, 'GET', '/backup/copies');
        expect(listed.body.copies).toHaveLength(1);
        const link = await cloud.call(restore, 'POST', '/backup/copies/download', { versionId: listed.body.copies[0].versionId });
        expect(link.status).toBe(200);
    });

    it('adds up the space of every folder on one account', async () => {
        const cloud = setup({ floor: 'free' });
        const first = await clinic(cloud);
        const second = await clinic(cloud);
        const both = account([first.backupId, second.backupId]);
        cloud.accounts.set(first.backupId, both);
        cloud.accounts.set(second.backupId, both);
        expect((await cloud.upload(first.upload, file('first'))).status).toBe(200);
        // Pretend the first folder's copy fills the plan.
        const list = cloud.storage.listCopies.bind(cloud.storage);
        cloud.storage.listCopies = async (key) => (await list(key)).map((copy) => ({ ...copy, bytes: PLANS.starter.backupStoredBytes }));
        expect((await cloud.upload(second.upload, file('second'))).body).toEqual({ error: 'storage_full' });
    });
});

describe('staff plan commands', () => {
    const id = 'a'.repeat(32);
    const tools = () => {
        const table = fakeAccountsTable();
        const store = new PlanStore('accounts', table.client, () => NOW);
        return { table, store, run: (line: string) => planCommand(line.split(' '), store, NOW) };
    };

    it('sets, shows, schedules and links, keeping who did it', async () => {
        const { table, store, run } = tools();
        expect(await run(`show backup ${id}`)).toContain('No account');
        expect(await run(`set backup ${id} pro --by Asha`)).toContain('10000 ABDM calls/day, 40 GiB backup');
        expect(await run(`set backup ${id} starter --from 2027-01-01 --by Asha`)).toContain('Changes to starter on 2026-12-31T18:30:00.000Z');
        const current = (await store.accountFor({ kind: 'backup', id }))!;
        expect(current).toMatchObject({ plan: 'pro', next: { plan: 'starter' } });
        expect(await run(`link ${current.accountId} relay cln_${'b'.repeat(20)} --by Asha`)).toContain(`relay cln_${'b'.repeat(20)}`);
        expect([...table.items.values()].filter((item) => item['actor']).map((item) => item['actor']!.S)).toEqual(['Asha', 'Asha', 'Asha']);
    });

    it('will not schedule a change after the plan has ended, and keeps a change already made', async () => {
        const { store, run } = tools();
        await run(`set backup ${id} pro --until 2026-12-26 --by Asha`);
        await expect(run(`set backup ${id} starter --from 2027-01-01 --by Asha`)).rejects.toThrow('ends before that date');
        await run(`set backup ${id} starter --from 2026-12-26 --by Asha`);
        const later = NOW + 5 * DAY;
        await planCommand(`set backup ${id} free --from 2027-02-01 --by Asha`.split(' '), store, later);
        expect(await store.accountFor({ kind: 'backup', id })).toMatchObject({ plan: 'starter', next: { plan: 'free' } });
    });

    it.each([
        `set backup ${id} pro`,
        `set backup ${id} pro --addon abdm --by Asha`,
        `set backup ${id} gold --by Asha`,
        `set backup short pro --by Asha`,
        `set relay ${id} pro --by Asha`,
        `set backup ${id} pro --until tomorrow --by Asha`,
        `set backup ${id} pro --by`,
        `set backup ${id} starter --from 2027-01-01 --by Asha`,
        'delete everything'
    ])('refuses "%s"', async (line) => {
        const { table, run } = tools();
        await expect(run(line)).rejects.toThrow();
        expect(table.items.size).toBe(0);
    });
});
