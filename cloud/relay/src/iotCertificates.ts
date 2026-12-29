import { X509Certificate } from 'node:crypto';
import {
    AttachPolicyCommand, AttachThingPrincipalCommand, CreateCertificateFromCsrCommand, CreateThingCommand, DeleteCertificateCommand,
    DeleteThingCommand, DetachPolicyCommand, DetachThingPrincipalCommand, IoTClient, ListThingPrincipalsCommand, UpdateCertificateCommand,
    UpdateThingCommand
} from '@aws-sdk/client-iot';
import type { CertificateLedger, DeviceCertificates } from './ports.js';

// IoT Core identities for the doorbell (#155). Each paired device is a thing
// named by its device ID, carrying its clinic ID as an attribute, with one
// active certificate issued from a CSR the desktop makes (so the private key
// never leaves the computer). The static policy lets a connection use only
// its own thing name as client ID and subscribe only to its own clinic's
// topic, read from that attribute; nothing may publish.
//
// Every certificate is recorded on the device row before it is attached, on
// condition that the device is still active, and revocation reads that record
// consistently once the device is revoked (see DynamoCertificateLedger). So a
// certificate request racing a revocation either fails its record or is
// retired by the revocation, and a failed retirement keeps the revocation's
// cleanup pending until it succeeds.

type Client = Pick<IoTClient, 'send'>;

export class CertificateError extends Error {
    constructor(readonly code: 'bad_csr' | 'device_revoked', message: string) {
        super(message);
    }
}

const named = (error: unknown, name: string) => (error as { name?: string })?.name === name;

export class IotDeviceCertificates implements DeviceCertificates {
    private readonly client: Client;

    constructor(private readonly policyName: string, private readonly ledger: CertificateLedger, options: { client?: Client } = {}) {
        this.client = options.client ?? new IoTClient({});
    }

    async issue(device: { deviceId: string; clinicId: string }, csrPem: string): Promise<{ certificatePem: string }> {
        let created;
        try {
            created = await this.client.send(new CreateCertificateFromCsrCommand({ certificateSigningRequest: csrPem, setAsActive: true }));
        } catch (error) {
            if (named(error, 'InvalidRequestException')) throw new CertificateError('bad_csr', 'The CSR was not accepted.');
            throw error;
        }
        const { certificateArn, certificateId, certificatePem } = created;
        if (!certificateArn || !certificateId || !certificatePem) throw new Error('IoT returned no certificate.');
        // Only P-256 keys: the desktop makes them, and nothing else should get a certificate.
        if (new X509Certificate(certificatePem).publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
            await this.retire(certificateArn, certificateId);
            throw new CertificateError('bad_csr', 'The CSR must be for a P-256 key.');
        }

        let recordedBefore: string[] | null;
        try {
            recordedBefore = await this.ledger.record(device.deviceId, certificateArn);
        } catch (error) {
            await this.retire(certificateArn, certificateId).catch(() => undefined);
            throw error;
        }
        if (!recordedBefore) {
            // Revoked meanwhile; the certificate has no policy and no thing yet.
            await this.retire(certificateArn, certificateId);
            throw new CertificateError('device_revoked', 'The device has been revoked.');
        }

        const attributePayload = { attributes: { clinicId: device.clinicId }, merge: false };
        try {
            await this.client.send(new CreateThingCommand({ thingName: device.deviceId, attributePayload }));
        } catch (error) {
            if (!named(error, 'ResourceAlreadyExistsException')) throw error;
            await this.client.send(new UpdateThingCommand({ thingName: device.deviceId, attributePayload }));
        }
        await this.client.send(new AttachPolicyCommand({ policyName: this.policyName, target: certificateArn }));
        await this.client.send(new AttachThingPrincipalCommand({ thingName: device.deviceId, principal: certificateArn }));

        // One certificate per device: retire the ones recorded before this one,
        // and any attached but never recorded. A certificate recorded after this
        // one belongs to a newer issue, which retires this one in turn.
        const current = new Set(await this.ledger.recorded(device.deviceId));
        const unrecorded = (await this.principals(device.deviceId)).filter((arn) => !current.has(arn));
        const earlier = new Set([...recordedBefore, ...unrecorded]);
        earlier.delete(certificateArn);
        for (const principal of earlier) await this.detachAndRetire(device.deviceId, principal);
        await this.ledger.forget(device.deviceId, [...earlier]);
        return { certificatePem };
    }

    /** Called once the device is revoked, so no certificate can be recorded for it any more. */
    async revoke(deviceId: string): Promise<void> {
        const all = new Set([...await this.ledger.recorded(deviceId), ...await this.principals(deviceId)]);
        for (const principal of all) await this.detachAndRetire(deviceId, principal);
        await this.ledger.forget(deviceId, [...all]);
        // A thing left behind (detaching is eventually consistent) has no
        // certificate, so nothing can connect as it.
        await this.client.send(new DeleteThingCommand({ thingName: deviceId })).catch(() => undefined);
    }

    private async principals(thingName: string): Promise<string[]> {
        const out: string[] = [];
        let nextToken: string | undefined;
        try {
            do {
                const page = await this.client.send(new ListThingPrincipalsCommand({ thingName, nextToken }));
                out.push(...(page.principals ?? []));
                nextToken = page.nextToken;
            } while (nextToken);
        } catch (error) {
            if (named(error, 'ResourceNotFoundException')) return [];
            throw error;
        }
        return out;
    }

    /** Also for a recorded certificate never attached, or one already retired. */
    private async detachAndRetire(thingName: string, certificateArn: string): Promise<void> {
        await this.retire(certificateArn, certificateArn.split('/').pop() as string, thingName);
    }

    /**
     * Revokes first, by ID: that alone stops it connecting. Then detaches it
     * and deletes it. A certificate this account does not have (deleted, or
     * issued by the account the stage ran in before, whose ARN would be
     * refused below) cannot connect here and has nothing left to undo.
     */
    private async retire(certificateArn: string, certificateId: string, thingName?: string): Promise<void> {
        try {
            await this.client.send(new UpdateCertificateCommand({ certificateId, newStatus: 'REVOKED' }));
        } catch (error) {
            if (named(error, 'ResourceNotFoundException')) return;
            // Revoked already (nothing here transfers certificates).
            if (!named(error, 'CertificateStateException')) throw error;
        }
        const gone = (error: unknown) => {
            if (!named(error, 'ResourceNotFoundException')) throw error;
        };
        if (thingName) await this.client.send(new DetachThingPrincipalCommand({ thingName, principal: certificateArn })).catch(gone);
        await this.client.send(new DetachPolicyCommand({ policyName: this.policyName, target: certificateArn })).catch(gone);
        await this.client.send(new DeleteCertificateCommand({ certificateId })).catch(() => undefined);
    }
}
