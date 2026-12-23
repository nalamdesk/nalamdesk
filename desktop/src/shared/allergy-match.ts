/**
 * Whether a medicine touches a recorded allergy. The consultation screen and
 * the server both use this, so they stop on the same lines.
 *
 * It holds the same ingredient under another name, the members of a class
 * that the allergy itself names, and two related families the clinic chose to
 * be warned about (penicillin to cephalosporins, aspirin to other NSAIDs).
 * A doctor can still prescribe with a written reason.
 */
export interface AllergyMedicine {
    medicine?: string | null;
    name?: string | null;
    generic_name?: string | null;
    brand_name?: string | null;
}

/** One ingredient, several names. */
const SAME_INGREDIENT: string[][] = [
    ['aspirin', 'acetylsalicylic acid'],
    ['paracetamol', 'acetaminophen'],
    ['amoxicillin', 'amoxycillin'],
];

const PENICILLINS = ['penicillin', 'amoxicillin', 'amoxycillin', 'ampicillin', 'cloxacillin',
    'flucloxacillin', 'oxacillin', 'piperacillin', 'co-amoxiclav'];
const CEPHALOSPORINS = ['cefaclor', 'cefadroxil', 'cefalexin', 'cephalexin', 'cefazolin', 'cefdinir', 'cefepime',
    'cefixime', 'cefoperazone', 'cefotaxime', 'cefpodoxime', 'cefprozil', 'ceftazidime',
    'ceftriaxone', 'cefuroxime'];
const SULFAS = ['sulfamethoxazole', 'sulphamethoxazole', 'sulfadiazine', 'sulphadiazine', 'sulfadoxine',
    'sulphadoxine', 'co-trimoxazole', 'cotrimoxazole', 'sulfasalazine', 'sulphasalazine'];
const NSAIDS = ['aspirin', 'acetylsalicylic acid', 'ibuprofen', 'diclofenac', 'aceclofenac', 'naproxen',
    'ketoprofen', 'ketorolac', 'mefenamic acid', 'piroxicam', 'indomethacin', 'etoricoxib',
    'celecoxib', 'nimesulide'];

/** What is written in the allergy, and the medicines it warns about. */
const FAMILIES: { named: RegExp; members: string[] }[] = [
    { named: /\bpenicillins?\b/, members: [...PENICILLINS, ...CEPHALOSPORINS] },
    { named: /\bcephalosporins?\b/, members: CEPHALOSPORINS },
    { named: /\b(sulfa|sulpha)\b|\bsul(f|ph)onamides?\b/, members: SULFAS },
    { named: /\b(nsaids?|aspirin|acetylsalicylic acid)\b/, members: NSAIDS },
];

/** Seeded brands whose ingredient matters above, for names typed by hand. */
const BRANDS: Record<string, string> = {
    augmentin: 'amoxicillin + clavulanate',
    moxikind: 'amoxicillin',
    zifi: 'cefixime',
    ecosprin: 'aspirin',
    brufen: 'ibuprofen',
    voveran: 'diclofenac',
    crocin: 'paracetamol',
    dolo: 'paracetamol',
};

const clean = (value: unknown): string => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();

const hasWord = (text: string, word: string): boolean =>
    new RegExp(`(^|[^a-z])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z])`).test(text);

export function medicineMatchesAllergy(line: AllergyMedicine, substance: unknown): boolean {
    const name = clean(line.medicine || line.name);
    const allergy = clean(substance);
    if (!name || !allergy) return false;
    if (name.includes(allergy) || allergy.includes(name)) return true;

    const brands = name.split(/[^a-z]+/).map((word) => BRANDS[word]).filter(Boolean);
    const known = [clean(line.generic_name), clean(line.brand_name), ...brands].filter(Boolean);
    const everything = [name, ...known].join(' | ');

    // The allergy names one ingredient of a picked line, or the other way round.
    const ingredients = known.flatMap((text) => text.split('+')).map((part) => part.trim())
        .filter((part) => part.length >= 4);
    if (ingredients.some((part) => hasWord(allergy, part))) return true;
    if (known.some((text) => hasWord(text, allergy))) return true;

    if (SAME_INGREDIENT.some((names) => names.some((n) => hasWord(allergy, n))
        && names.some((n) => everything.includes(n)))) return true;

    return FAMILIES.some((group) => group.named.test(allergy)
        && group.members.some((member) => everything.includes(member)));
}
