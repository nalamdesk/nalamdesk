/**
 * The recovery codes on one printed page, as a PDF. A page of plain text is
 * little enough to write by hand, so the sealed pages carry no PDF library.
 */

const escaped = (text: string) => text.replace(/[\\()]/g, '\\$&').replace(/[^\x20-\x7e\\]/g, '?');

/** One line of text, at `y` points above the foot of an A4 page. */
const line = (font: 'F1' | 'F2' | 'F3', size: number, y: number, text: string) =>
    `BT /${font} ${size} Tf 72 ${y} Td (${escaped(text)}) Tj ET\n`;

/** The same as plain text, to paste into a password manager. */
export const recoveryText = (organisation: string, codes: string[]) =>
    ['NalamDesk recovery codes', `Organisation ID: ${organisation}`, ...codes.map((code, i) => `${i + 1}. ${code}`), 'Each code works once.'].join('\n');

export function recoverySheet(organisation: string, codes: string[], made: Date): Uint8Array {
    const content = line('F1', 20, 760, 'NalamDesk recovery codes') +
        line('F2', 12, 728, `Organisation ID: ${organisation}`) +
        line('F2', 12, 710, `Made on ${made.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`) +
        codes.map((code, i) => line('F3', 14, 660 - i * 34, `${i + 1}.  ${code}`)).join('') +
        line('F2', 11, 450, 'If every device is lost, any one of these brings your records back. Each works once.') +
        line('F2', 11, 434, 'Anyone who has one can open your records. Keep this page locked away, apart from the devices.') +
        line('F2', 11, 418, 'Nobody, including NalamDesk, can make new ones for you.');
    const font = (name: string) => `<< /Type /Font /Subtype /Type1 /BaseFont /${name} >>`;
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R ' +
            '/Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
        `<< /Length ${content.length} >>\nstream\n${content}endstream`,
        font('Helvetica-Bold'), font('Helvetica'), font('Courier-Bold')
    ];
    // All of it is ASCII, so a character is a byte, which the offsets count in.
    let pdf = '%PDF-1.4\n';
    const offsets = objects.map((object, i) => {
        const at = pdf.length;
        pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
        return at;
    });
    const xref = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
        offsets.map((at) => `${String(at).padStart(10, '0')} 00000 n \n`).join('') +
        `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return new TextEncoder().encode(pdf);
}
