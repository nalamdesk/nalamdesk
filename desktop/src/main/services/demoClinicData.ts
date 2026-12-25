/**
 * The made-up clinic behind "Load demo data" and the public demo. Every name,
 * number and record here is invented (written with AI) and is about no real
 * person or clinic. A fixed seed gives the same clinic every time.
 */

export interface DemoMedicine {
    medicine: string; form: string; dosage: string; route: string; frequency: string;
    duration: string; instruction: string; quantity: number; unit: string;
}

export interface DemoCase {
    diagnosis: string;
    symptoms: string;
    notes: string;
    medicines: string[];
    /** A long-term condition put on the chart, with repeat visits. */
    chronic?: boolean;
    labs?: string[];
    /** Youngest and oldest patient this is plausible for. */
    ages: [number, number];
}

const med = (medicine: string, form: string, frequency: string, duration: string, quantity: number,
    instruction: string, dosage = '1 tablet', route = 'Oral', unit = 'tablet'): DemoMedicine =>
    ({ medicine, form, dosage, route, frequency, duration, instruction, quantity, unit });

export const DEMO_MEDICINES: Record<string, DemoMedicine> = {
    metformin: med('Metformin 500 mg', 'Tablet', 'Twice daily', '30 days', 60, 'After food'),
    glimepiride: med('Glimepiride 1 mg', 'Tablet', 'Once daily', '30 days', 30, 'Before breakfast'),
    amlodipine: med('Amlodipine 5 mg', 'Tablet', 'Once daily', '30 days', 30, 'In the morning'),
    telmisartan: med('Telmisartan 40 mg', 'Tablet', 'Once daily', '30 days', 30, 'In the morning'),
    atorvastatin: med('Atorvastatin 10 mg', 'Tablet', 'At bedtime', '30 days', 30, 'After dinner'),
    thyroxine: med('Levothyroxine 50 mcg', 'Tablet', 'Once daily', '30 days', 30, 'Empty stomach'),
    paracetamol: med('Paracetamol 500 mg', 'Tablet', 'Three times daily', '3 days', 9, 'After food'),
    cetirizine: med('Cetirizine 10 mg', 'Tablet', 'At bedtime', '5 days', 5, 'May cause drowsiness'),
    amoxicillin: med('Amoxicillin 500 mg', 'Capsule', 'Three times daily', '5 days', 15, 'Finish the course', '1 capsule', 'Oral', 'capsule'),
    azithromycin: med('Azithromycin 500 mg', 'Tablet', 'Once daily', '3 days', 3, 'One hour before food'),
    pantoprazole: med('Pantoprazole 40 mg', 'Tablet', 'Once daily', '14 days', 14, 'Before breakfast'),
    ors: med('ORS sachet', 'Powder', 'As needed', '3 days', 6, 'One sachet in 1 litre of water', '1 sachet', 'Oral', 'sachet'),
    ibuprofen: med('Ibuprofen 400 mg', 'Tablet', 'Twice daily', '5 days', 10, 'After food'),
    salbutamol: med('Salbutamol inhaler 100 mcg', 'Inhaler', 'As needed', '30 days', 1, 'Rinse mouth after use', '2 puffs', 'Inhalation', 'inhaler'),
    montelukast: med('Montelukast 10 mg', 'Tablet', 'At bedtime', '30 days', 30, 'After dinner'),
    ferrous: med('Ferrous ascorbate 100 mg', 'Tablet', 'Once daily', '30 days', 30, 'After lunch'),
    calcium: med('Calcium with vitamin D3', 'Tablet', 'Once daily', '30 days', 30, 'After food'),
    nitrofurantoin: med('Nitrofurantoin 100 mg', 'Capsule', 'Twice daily', '5 days', 10, 'After food', '1 capsule', 'Oral', 'capsule'),
    clotrimazole: med('Clotrimazole 1% cream', 'Cream', 'Twice daily', '14 days', 1, 'Apply thinly', 'Apply', 'Topical', 'tube')
};

export const DEMO_CASES: DemoCase[] = [
    { diagnosis: 'Type 2 diabetes mellitus', symptoms: 'Routine review, occasional tiredness', notes: 'Feet examined, no ulcers. Diet and walking advised.', medicines: ['metformin', 'glimepiride'], chronic: true, labs: ['HBA1C', 'FBS'], ages: [38, 80] },
    { diagnosis: 'Hypertension', symptoms: 'Routine blood pressure review', notes: 'Chest clear, no pedal oedema. Salt restriction advised.', medicines: ['amlodipine', 'telmisartan'], chronic: true, labs: ['RFT', 'LIPID'], ages: [35, 84] },
    { diagnosis: 'Hypothyroidism', symptoms: 'Fatigue and weight gain', notes: 'No goitre. Recheck TSH in six weeks.', medicines: ['thyroxine'], chronic: true, labs: ['TFT'], ages: [22, 70] },
    { diagnosis: 'Dyslipidaemia', symptoms: 'Came with a health check report', notes: 'Advised less fried food and daily walking.', medicines: ['atorvastatin'], chronic: true, labs: ['LIPID'], ages: [35, 75] },
    { diagnosis: 'Bronchial asthma', symptoms: 'Wheeze and night cough', notes: 'Bilateral rhonchi. Inhaler technique checked.', medicines: ['salbutamol', 'montelukast'], chronic: true, ages: [8, 65] },
    { diagnosis: 'Osteoarthritis of knee', symptoms: 'Knee pain on climbing stairs', notes: 'Crepitus both knees. Quadriceps exercises shown.', medicines: ['paracetamol', 'calcium'], chronic: true, ages: [50, 85] },
    { diagnosis: 'Viral fever', symptoms: 'Fever and body ache for two days', notes: 'Throat mildly congested, chest clear. Fluids advised.', medicines: ['paracetamol', 'cetirizine'], labs: ['CBC', 'DENGUE'], ages: [3, 75] },
    { diagnosis: 'Upper respiratory infection', symptoms: 'Cold, sore throat and cough', notes: 'Throat congested, chest clear. Steam inhalation.', medicines: ['cetirizine', 'paracetamol'], ages: [3, 75] },
    { diagnosis: 'Acute pharyngitis', symptoms: 'Painful swallowing and fever', notes: 'Tonsils enlarged with exudate.', medicines: ['amoxicillin', 'paracetamol'], ages: [6, 60] },
    { diagnosis: 'Acute gastritis', symptoms: 'Upper abdominal burning after meals', notes: 'Mild epigastric tenderness. Avoid late, spicy meals.', medicines: ['pantoprazole'], ages: [18, 75] },
    { diagnosis: 'Acute gastroenteritis', symptoms: 'Loose stools and vomiting since yesterday', notes: 'Mild dehydration. Abdomen soft.', medicines: ['ors', 'paracetamol'], ages: [4, 75] },
    { diagnosis: 'Lower back pain', symptoms: 'Back pain after lifting', notes: 'No radiation, straight leg raise negative.', medicines: ['ibuprofen', 'pantoprazole'], ages: [22, 70] },
    { diagnosis: 'Iron deficiency anaemia', symptoms: 'Tiredness and giddiness', notes: 'Pallor present. Iron-rich foods advised.', medicines: ['ferrous'], labs: ['CBC'], ages: [14, 60] },
    { diagnosis: 'Urinary tract infection', symptoms: 'Burning urination and frequency', notes: 'No flank tenderness. Plenty of water.', medicines: ['nitrofurantoin'], labs: ['URINE'], ages: [18, 75] },
    { diagnosis: 'Fungal skin infection', symptoms: 'Itchy ring-shaped patch', notes: 'Keep the area dry.', medicines: ['clotrimazole', 'cetirizine'], ages: [8, 70] },
    { diagnosis: 'Lower respiratory infection', symptoms: 'Productive cough and fever', notes: 'Crepitations at right base. Review in three days.', medicines: ['azithromycin', 'paracetamol'], labs: ['XRAY-CHEST', 'CBC'], ages: [18, 80] }
];

export const DEMO_FEMALE_NAMES = ['Meenakshi', 'Fatima', 'Lakshmi', 'Kavitha', 'Deepa', 'Anitha', 'Revathi', 'Nirmala', 'Shanthi', 'Divya', 'Priya', 'Sangeetha', 'Jayanthi', 'Mary', 'Ayesha', 'Vasanthi', 'Geetha', 'Swathi', 'Radha', 'Kamala', 'Sunita', 'Harini', 'Nandini', 'Selvi', 'Usha', 'Zeenath', 'Pooja', 'Bhavani'];
export const DEMO_MALE_NAMES = ['Rajesh', 'Arun', 'Murugan', 'Karthik', 'Suresh', 'Ramesh', 'Ibrahim', 'Joseph', 'Senthil', 'Vignesh', 'Prakash', 'Ganesh', 'Manikandan', 'Abdul', 'Velu', 'Dinesh', 'Balaji', 'Mohan', 'Sathish', 'Anand', 'Ravi', 'Saravanan', 'Imran', 'David', 'Kumaresan', 'Naveen', 'Gopal', 'Ashok'];
/** Endings used as surnames by women only. */
export const DEMO_FEMALE_SURNAMES = ['Begum', 'Ammal', 'Devi'];
export const DEMO_SURNAMES = ['Sundaram', 'Kumar', 'Pillai', 'Joseph', 'Raj', 'Pandian', 'Iyer', 'Nair', 'Reddy', 'Krishnan', 'Subramanian', 'Natarajan', 'Selvam', 'Fernandes', 'Khan', 'Rao', 'Menon', 'Chandran', 'Perumal', 'Ganesan'];
export const DEMO_AREAS = [
    'Mela Masi Street, Madurai', 'Anna Nagar, Madurai', 'KK Nagar, Madurai', 'Thillai Nagar, Trichy', 'Gandhi Nagar, Coimbatore',
    'Temple Street, Thanjavur', 'Bazaar Road, Dindigul', 'South Car Street, Tirunelveli', 'Velachery, Chennai', 'Fairlands, Salem'
];
export const DEMO_BLOOD_GROUPS = ['O+', 'O+', 'B+', 'B+', 'A+', 'A+', 'AB+', 'O-', 'B-', 'A-'];
export const DEMO_ALLERGIES = [['Penicillin', 'Rash'], ['Sulfa drugs', 'Itching'], ['Aspirin', 'Wheeze'], ['Peanuts', 'Swelling of lips'], ['Dust', 'Sneezing']];

/** Repeatable pseudo-random numbers (mulberry32). */
export function demoRandom(seed: number) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
    return {
        int,
        pick: <T>(list: readonly T[]): T => list[int(0, list.length - 1)],
        chance: (p: number) => next() < p
    };
}
