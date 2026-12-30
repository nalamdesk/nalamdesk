// Sends login codes on WhatsApp through AWS End User Messaging Social, with a
// Meta "authentication" template that has a copy-code button. The number has to
// be linked to the AWS account first, and the template approved by Meta.
import { SendWhatsAppMessageCommand, SocialMessagingClient } from '@aws-sdk/client-socialmessaging';
import type { CodeSender } from './ports.js';

const META_API_VERSION = 'v23.0';

export interface WhatsAppConfig {
    /** AWS's id (or ARN) for the linked sending number. */
    phoneNumberId: string;
    template: string;
    language: string;
}

/** Reads `{"phoneNumberId", "template", "language"?}`; anything incomplete means WhatsApp is not set up. */
export function whatsAppConfig(json: string | undefined): WhatsAppConfig | undefined {
    if (!json) return undefined;
    let given: Partial<Record<keyof WhatsAppConfig, unknown>>;
    try {
        given = JSON.parse(json) ?? {};
    } catch {
        return undefined;
    }
    const { phoneNumberId, template, language = 'en_US' } = given;
    if (typeof phoneNumberId !== 'string' || !/(^phone-number-id-|:phone-number-id\/)[0-9a-zA-Z]+$/.test(phoneNumberId)) return undefined;
    if (typeof template !== 'string' || !/^[a-z0-9_]{1,512}$/.test(template)) return undefined;
    if (typeof language !== 'string' || !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(language)) return undefined;
    return { phoneNumberId, template, language };
}

export class WhatsAppCodeSender implements CodeSender {
    readonly channel = 'whatsapp';

    constructor(
        private readonly config: WhatsAppConfig,
        private readonly client: Pick<SocialMessagingClient, 'send'> = new SocialMessagingClient({ maxAttempts: 2 })
    ) {}

    async send(number: string, code: string) {
        const parameters = [{ type: 'text', text: code }];
        await this.client.send(new SendWhatsAppMessageCommand({
            originationPhoneNumberId: this.config.phoneNumberId,
            metaApiVersion: META_API_VERSION,
            message: new TextEncoder().encode(JSON.stringify({
                messaging_product: 'whatsapp',
                recipient_type: 'individual',
                to: `+91${number}`,
                type: 'template',
                template: {
                    name: this.config.template,
                    language: { code: this.config.language },
                    // Meta takes the code twice: in the text, and on the button that copies it.
                    components: [
                        { type: 'body', parameters },
                        { type: 'button', sub_type: 'url', index: '0', parameters }
                    ]
                }
            }))
        }));
    }
}
