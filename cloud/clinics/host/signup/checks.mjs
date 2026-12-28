// What each field of the sign-up form must hold. The server decides with this
// (server.mjs); the page uses it too, to say so while the form is filled in.

export const FIELDS = { clinicName: 120, clinicId: 41, contactName: 80, email: 120, phone: 20, city: 60, notes: 500 };

const CLINIC_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;

/** An Indian number's ten digits, without the country's code or the 0 it may be typed with. */
export const phoneDigits = (text) => text.replace(/[\s().-]/g, '').replace(/^(?:\+?91|0)(?=\d{10}$)/, '');

/** The request as it is kept, from `get`, which gives a field's text. */
export function clean(get, sealed = false) {
    const line = (name) => String(get(name) ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    return {
        clinicName: line('clinicName'),
        // An organisation has no link of its own.
        clinicId: sealed ? '' : line('clinicId').toLowerCase(),
        contactName: line('contactName'),
        email: line('email').toLowerCase(),
        phone: phoneDigits(line('phone')),
        city: line('city'),
        notes: line('notes')
    };
}

/** A message for each field that is wrong. */
export function check(request, accepted, sealed = false) {
    const errors = {};
    for (const [field, max] of Object.entries(FIELDS)) {
        if (request[field].length > max) errors[field] = `Keep this under ${max} characters.`;
    }
    if (request.clinicName.length < 3) errors.clinicName = sealed ? "Enter your organisation's name." : 'Enter your clinic or hospital name.';
    if (request.clinicId && (!CLINIC_ID.test(request.clinicId) || request.clinicId.includes('--') || request.clinicId.endsWith('-'))) {
        errors.clinicId = 'Use 2 to 41 lowercase letters, digits and single hyphens.';
    }
    if (request.contactName.length < 2) errors.contactName = 'Enter your name.';
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(request.email)) errors.email = 'Enter an email address we can reach you at.';
    if (!/^[1-9]\d{9}$/.test(request.phone)) errors.phone = 'Enter a 10-digit phone number.';
    if (request.city.length < 2) errors.city = 'Enter your city or town.';
    if (!accepted) errors.terms = 'Accept the terms to continue.';
    return errors;
}
