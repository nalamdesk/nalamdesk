import type { DatabaseService } from '../../main/services/DatabaseService';
import { BookingError, type ListingDetails } from '../../main/booking/BookingInboxService';
import { publishHours } from '../../main/booking/publishHours';
import { cleanProfile, hasHours, type BookingProfile } from '../../shared/booking-profile';
import { serverUnit, type Unit } from '../../main/services/unit';
import type { ClinicServices } from './clinicServices';

/**
 * Cloud pairing and online booking methods (#196), shared by the desktop, the
 * server and the hosted app's browsers, so nothing here needs Node.
 */

export type MethodAccess = 'user' | 'admin' | 'desk';

export interface MethodUser {
    id: number;
    role: string;
}

export interface ClinicMethod {
    access: MethodAccess;
    /**
     * True when the method guards its own database writes, so it runs
     * outside restore-drained work and a restore never waits on its network
     * call (the mailbox reader fences each save itself).
     */
    selfFenced?: boolean;
    run(args: unknown[], user: MethodUser): unknown;
}

const DESK_ROLES = new Set(['doctor', 'receptionist', 'admin']);

export class MethodAccessError extends Error {
    constructor(readonly status: 401 | 403) {
        super(status === 401 ? 'Unauthorized' : 'Forbidden');
    }
}

/** Throws unless `user` may call a method with `access`. */
export function assertMethodAccess(access: MethodAccess, user: MethodUser | null | undefined): asserts user is MethodUser {
    if (!user) throw new MethodAccessError(401);
    if (access === 'admin' && user.role !== 'admin') throw new MethodAccessError(403);
    if (access === 'desk' && !DESK_ROLES.has(user.role)) throw new MethodAccessError(403);
}

export function input(args: unknown[]): Record<string, unknown> {
    const first = args[0];
    return first && typeof first === 'object' ? first as Record<string, unknown> : {};
}

function text(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    return '';
}

export type CloudMethodServices = Pick<ClinicServices, 'cloudLink' | 'cloudStatus' | 'cloudFacilities'>
    /** Wraps each database step, where the store saves only when a step ends. */
    & { unit?: Unit };

export function createCloudMethods(db: DatabaseService, services: CloudMethodServices): Record<string, ClinicMethod> {
    const unit = <T>(work: () => T) => (services.unit ?? serverUnit)(work);
    // Each call acts on the caller's facility (#215): the request's on the
    // server, the signed-in session's on the desktop.
    const link = () => services.cloudLink;
    const status = () => services.cloudStatus();
    const requirePaired = () => {
        if (!link().pairing.isPaired()) throw new Error('This facility is not paired with NalamDesk Cloud.');
    };
    const hoursStore = () => ({
        getBookingProfile: () => db.getBookingProfile(),
        getAppointments: (date: string) => db.getAppointments(date) as { time?: string; status?: string }[]
    });
    const publish = () => publishHours(link().booking, hoursStore(), unit);
    /** What the page shows. A field left empty is left out, unless `clear` says to empty it. */
    const listing = (profile: BookingProfile, clear?: BookingProfile): ListingDetails => {
        const field = (key: 'doctor' | 'address' | 'phone') => profile[key] || (clear?.[key] ? '' : undefined);
        // The cloud takes a state only with its district.
        const area = profile.district ? { state: profile.state, district: profile.district, taluk: profile.taluk }
            : clear?.district ? { state: 0 } : {};
        return {
            name: profile.name,
            city: profile.city,
            ...area,
            specialty: profile.specialty || undefined,
            doctor: field('doctor'),
            address: field('address'),
            phone: field('phone'),
            slug: profile.slug || undefined,
            hours: hasHours(profile) || (clear && hasHours(clear)) ? profile.hours : undefined
        };
    };
    const bookingError = (error: unknown) =>
        error instanceof BookingError ? new Error(`${error.code}: ${error.message}`) : error;
    return {
        cloudGetStatus: { access: 'user', run: () => status() },
        cloudListFacilities: { access: 'admin', run: () => services.cloudFacilities() },
        cloudRequestPairing: {
            access: 'admin',
            async run(args) {
                const body = input(args);
                await link().pairing.request({ hfrId: text(body['hfrId']), label: text(body['label']) });
                return status();
            }
        },
        cloudCancelPairing: {
            access: 'admin',
            async run() {
                await link().pairing.cancel();
                return status();
            }
        },
        cloudActivatePairing: {
            access: 'admin',
            async run(args) {
                await link().pairing.activate({ code: text(input(args)['code']) });
                return status();
            }
        },
        cloudForgetPairing: {
            access: 'admin',
            async run() {
                await link().pairing.forget();
                await unit(() => db.saveSettings({ cloud_enabled: 0, cloud_clinic_id: null }));
                return status();
            }
        },
        cloudEnableListing: {
            access: 'admin',
            async run(args) {
                requirePaired();
                const body = input(args);
                const name = text(body['name']).trim();
                const city = text(body['city']).trim();
                if (!name || !city) throw new Error('Clinic name and city are required.');
                const saved = await unit(() => db.getBookingProfile());
                const profile = cleanProfile({ ...saved, name, city, specialty: text(body['specialty']) });
                const slug = await link().booking.enableListing(listing(profile)).catch((error) => { throw bookingError(error); });
                const clinicId = link().pairing.status().clinicId ?? null;
                await unit(() => {
                    db.saveBookingProfile({ ...profile, slug: slug ?? profile.slug });
                    db.saveSettings({ cloud_enabled: 1, cloud_clinic_id: clinicId });
                });
                // The listing stands even if the times do not go out now; they are tried again hourly.
                await publish().catch(() => undefined);
                return status();
            }
        },
        cloudDisableListing: {
            access: 'admin',
            async run() {
                if (link().pairing.isPaired()) await link().booking.disableListing();
                await unit(() => db.saveSettings({ cloud_enabled: 0 }));
                return status();
            }
        },
        cloudGetBookingProfile: {
            access: 'user',
            async run() {
                return { profile: await unit(() => db.getBookingProfile()), siteUrl: link().bookingSiteUrl() };
            }
        },
        // Saves the page and hours here, then updates the page and the open
        // times patients see, when this facility takes requests.
        cloudSaveBookingProfile: {
            access: 'admin',
            async run(args) {
                const before = await unit(() => db.getBookingProfile());
                let profile = cleanProfile({ ...before, ...input(args) });
                const paired = link().pairing.isPaired();
                const listed = paired && status().listingEnabled && !!profile.name && !!profile.city;
                let failure: unknown;
                if (listed) {
                    try {
                        const slug = await link().booking.enableListing(listing(profile, before));
                        profile = { ...profile, slug: slug ?? profile.slug };
                    } catch (error) {
                        // What NalamBook refuses is not saved. Offline or a service
                        // that is down: saved here, to be sent again.
                        if (error instanceof BookingError && !((error.status ?? 0) >= 500 || error.status === 429)) {
                            if (error.code === 'bad_request') throw new Error('NalamBook did not accept these details. Check the phone number and address.');
                            throw bookingError(error);
                        }
                        failure = error;
                    }
                }
                await unit(() => db.saveBookingProfile(profile));
                if (failure) throw new Error('Saved on this computer, but NalamBook could not be updated. Save again when online.');
                const published = listed ? await publish().catch(() => {
                    throw new Error('Saved, but the open times could not be sent to NalamBook. They are tried again every hour.');
                }) : null;
                return { profile, listed, published };
            }
        },
        cloudPublishSlots: {
            access: 'admin',
            async run(args) {
                requirePaired();
                const [slots, dates] = args;
                const published = await link().booking.publishSlots(
                    Array.isArray(dates) ? dates : [], Array.isArray(slots) ? slots : []);
                return { published };
            }
        },
        cloudSyncNow: {
            access: 'user',
            selfFenced: true,
            async run() {
                if (!link().pairing.isPaired()) return { success: false, paired: false, saved: 0 };
                const saved = await link().checkMailbox();
                return { success: true, paired: true, saved };
            }
        },
        cloudGetPublishedSlots: {
            access: 'user',
            run(args) {
                if (!link().pairing.isPaired()) return [];
                const day = text(args[0]);
                return link().booking.publishedSlots(day, day);
            }
        },
        // Accept or decline an online booking request: the cloud first (it
        // books or releases the slot and updates the patient's status page),
        // then locally.
        cloudDecide: {
            access: 'desk',
            async run(args) {
                const body = input(args);
                const ref = text(body['ref']);
                const decision = body['decision'] === 'accepted' || body['decision'] === 'declined' ? body['decision'] : null;
                if (!decision) throw new Error('Decision must be accepted or declined.');
                // An acceptance carries the appointment's slot, booked locally
                // in the same transaction that marks the request accepted.
                const date = text(body['date']);
                const time = text(body['time']);
                if (decision === 'accepted' && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time))) {
                    throw new Error('An accepted booking needs a date and time.');
                }
                const slot = decision === 'accepted' ? { date, time } : undefined;
                try {
                    await link().booking.decide(ref, decision, slot);
                } catch (error) {
                    // Requests left over from the retired cloud sync have no
                    // online reference; they are decided locally only.
                    if (error instanceof BookingError && error.code === 'bad_ref') {
                        await unit(() => {
                            if (slot) db.acceptAppointmentRequest(ref, slot);
                            else db.updateAppointmentRequestStatus(ref, 'rejected');
                        });
                        return { success: true, local: true };
                    }
                    if (error instanceof BookingError) throw new Error(`${error.code}: ${error.message}`);
                    throw error;
                }
                return { success: true };
            }
        }
    };
}
