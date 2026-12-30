// Sends login codes through Amazon SNS. Until AWS takes the account out of the
// SMS sandbox, only numbers verified there receive them. Sent over the
// international route, which needs no sender registration in India.
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import type { CodeSender } from './ports.js';

export class SnsCodeSender implements CodeSender {
    constructor(private readonly sns: Pick<SNSClient, 'send'> = new SNSClient({ maxAttempts: 2 })) {}

    async send(number: string, code: string) {
        await this.sns.send(new PublishCommand({
            PhoneNumber: `+91${number}`,
            Message: `${code} is your NalamBook code. It works for 10 minutes. Do not share it with anyone.`,
            MessageAttributes: { 'AWS.SNS.SMS.SMSType': { DataType: 'String', StringValue: 'Transactional' } }
        }));
    }
}
