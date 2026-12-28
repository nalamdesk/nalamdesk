// Says what is wrong with a field once it has been left, and before sending.
// Without this script the server says the same after sending.
import { check, clean, phoneDigits } from './checks.mjs';

const form = document.querySelector('form[data-signup]');
const sealed = form.dataset.signup === 'sealed';
const { terms, phone } = form.elements;
const errors = () => check(clean((name) => form.elements[name]?.value, sealed), terms.checked, sealed);

function show(name, message) {
    const field = form.elements[name];
    let line = document.getElementById(`${name}-error`);
    if (!message) {
        line?.remove();
        field.removeAttribute('aria-invalid');
        field.removeAttribute('aria-describedby');
        return;
    }
    if (!line) {
        line = document.createElement('p');
        line.className = 'error';
        line.id = `${name}-error`;
        (field.closest('.affix, .check') ?? field).after(line);
    }
    line.textContent = message;
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', line.id);
}

/** Left once, or sent: from then on it is checked at every change. */
const checked = new Set([...form.querySelectorAll('[aria-invalid]')].map((field) => field.name));
const update = ({ target }) => { if (checked.has(target.name)) show(target.name, errors()[target.name]); };

phone.addEventListener('input', () => {
    const typed = phoneDigits(phone.value.replace(/[^\d+]/g, ''));
    // Room for a country's code or a 0 while one is being typed.
    const room = typed.startsWith('+') ? 13 : typed.startsWith('0') ? 11 : 10;
    const kept = typed.slice(0, room);
    if (phone.value !== kept) phone.value = kept;
});
form.addEventListener('input', update);
form.addEventListener('change', update);
form.addEventListener('focusout', (event) => {
    const { name, value } = event.target;
    // Passing through an empty field is not a mistake yet.
    if (!name || !(name in form.elements) || !value) return;
    checked.add(name);
    update(event);
});
form.addEventListener('submit', (event) => {
    const found = errors();
    const names = Object.keys(found);
    if (!names.length) return;
    event.preventDefault();
    for (const name of names) {
        checked.add(name);
        show(name, found[name]);
    }
    [...form.elements].find((field) => names.includes(field.name))?.focus();
});
