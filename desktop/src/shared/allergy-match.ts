/**
 * Whether a medicine touches a recorded allergy. The consultation screen and
 * the server both use this, so they stop on the same lines.
 *
 * It holds the same ingredient under another name, the families an allergy
 * covers, and related families to warn about. A warning is not a ban: the
 * doctor can still prescribe with a written reason. The lists follow product
 * labels (cited in pull request #336); no doctor has reviewed them.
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
    'flucloxacillin', 'oxacillin', 'nafcillin', 'piperacillin', 'ticarcillin', 'carbenicillin', 'co-amoxiclav'];
const CEPHALOSPORINS = ['cefaclor', 'cefadroxil', 'cefalexin', 'cephalexin', 'cefradine', 'cephradine', 'cefazolin',
    'cefdinir', 'cefditoren', 'cefepime', 'cefixime', 'cefoperazone', 'cefotaxime', 'cefoxitin', 'cefpirome',
    'cefpodoxime', 'cefprozil', 'ceftaroline', 'ceftazidime', 'ceftibuten', 'ceftriaxone', 'cefuroxime'];
const CARBAPENEMS = ['meropenem', 'imipenem', 'ertapenem', 'doripenem', 'faropenem'];
const SULFA_DRUGS = ['sulfamethoxazole', 'sulphamethoxazole', 'sulfadiazine', 'sulphadiazine', 'sulfadoxine',
    'sulphadoxine', 'co-trimoxazole', 'cotrimoxazole'];
const NSAIDS = ['aspirin', 'acetylsalicylic acid', 'ibuprofen', 'diclofenac', 'aceclofenac', 'naproxen',
    'ketoprofen', 'ketorolac', 'flurbiprofen', 'mefenamic acid', 'piroxicam', 'tenoxicam', 'meloxicam',
    'lornoxicam', 'indomethacin', 'etodolac', 'zaltoprofen', 'nimesulide', 'etoricoxib', 'celecoxib',
    'parecoxib'];
/** Salicylates that are not painkillers. */
const AMINOSALICYLATES = ['mesalazine', 'mesalamine', 'sulfasalazine', 'sulphasalazine', 'balsalazide', 'olsalazine'];

/** A family, written as its name or as any one of its medicines. */
const namedBy = (...words: string[]): RegExp => new RegExp(`(^|[^a-z])(${words.join('|')})($|[^a-z])`);

/** What is written in the allergy, and the medicines it warns about. */
const FAMILIES: { named: RegExp; members: string[] }[] = [
    { named: namedBy('penicillins?', ...PENICILLINS), members: [...PENICILLINS, ...CEPHALOSPORINS, ...CARBAPENEMS] },
    { named: namedBy('cephalosporins?', ...CEPHALOSPORINS), members: [...CEPHALOSPORINS, ...PENICILLINS, ...CARBAPENEMS] },
    // Celecoxib's label rules it out after a sulfonamide reaction.
    {
        named: namedBy('sulfa', 'sulpha', 'sulfonamides?', 'sulphonamides?', ...SULFA_DRUGS),
        members: [...SULFA_DRUGS, 'sulfasalazine', 'sulphasalazine', 'celecoxib'],
    },
    { named: namedBy('nsaids?', ...NSAIDS), members: NSAIDS },
    { named: namedBy('aspirin', 'acetylsalicylic acid', 'salicylates?'), members: [...NSAIDS, ...AMINOSALICYLATES] },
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
