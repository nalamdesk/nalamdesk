import { describe, expect, it } from 'vitest';
import { loginFromEnv } from '../src/bootstrap.js';
import { MemoryAccountStore } from '../src/memory.js';
import { WhatsAppCodeSender, whatsAppConfig } from '../src/whatsapp.js';
import { harness } from './helpers.js';

const config = { phoneNumberId: 'phone-number-id-0123456789abcdef', template: 'login_code', language: 'en_US' };

describe('WhatsApp login codes', () => {
    it('sends the authentication template with the code in the text and on the button', async () => {
        const inputs: { originationPhoneNumberId?: string; metaApiVersion?: string; message?: Uint8Array }[] = [];
        const sender = new WhatsAppCodeSender(config, { send: async (command: { input: (typeof inputs)[number] }) => { inputs.push(command.input); return {}; } } as never);
        await sender.send('9876543210', '042137');
        expect(inputs[0]!.originationPhoneNumberId).toBe(config.phoneNumberId);
        const message = JSON.parse(new TextDecoder().decode(inputs[0]!.message));
        expect(message.to).toBe('+919876543210');
        expect(message.template.name).toBe('login_code');
        expect(message.template.components.map((part: { parameters: { text: string }[] }) => part.parameters[0]!.text)).toEqual(['042137', '042137']);
    });

    it('turns login on only with a complete setting, as SMS is off', () => {
        expect(whatsAppConfig(JSON.stringify({ phoneNumberId: config.phoneNumberId, template: 'login_code' }))).toEqual(config);
        for (const json of [undefined, '{', 'null', '{}', '{"template":"login_code"}', '{"phoneNumberId":"+919876543210","template":"login_code"}']) {
            expect(whatsAppConfig(json)).toBeUndefined();
        }
        const env = { BOOKING_ACCOUNTS_TABLE: 't' };
        expect(loginFromEnv(env, {} as never, JSON.stringify(config))!.sender!.channel).toBe('whatsapp');
        expect(loginFromEnv(env, {} as never)).toBeUndefined();
        expect(loginFromEnv({ ...env, LOGIN_SMS: 'sns' }, {} as never)!.sender!.channel).toBeUndefined();
    });

    it('tells the page which way the code went', async () => {
        const h = await harness({ login: { store: new MemoryAccountStore(), sender: { channel: 'whatsapp', send: async () => undefined } } });
        const response = await h.app.request('/api/login/code', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '9876543210' }) });
        expect(await response.json()).toMatchObject({ sent: true, channel: 'whatsapp' });
    });
});
