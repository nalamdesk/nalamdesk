/**
 * Adds methods to existing roles without dropping current grants. Shared by
 * the desk-grant migrations (v32, v33) so repair migrations cannot drift
 * from the original grant logic.
 */
import { NLEM_2022_GENERICS } from '../catalog/nlem2022.seeds';

function grantRoleMethods(db: any, grants: Record<string, string[]>) {
    const get = db.prepare('SELECT permissions FROM roles WHERE name = ?');
    const set = db.prepare('UPDATE roles SET permissions = ? WHERE name = ?');
    for (const [name, add] of Object.entries(grants)) {
        try {
            const row = get.get(name) as { permissions?: string };
            set.run(JSON.stringify([...new Set([...JSON.parse(row?.permissions || '[]'), ...add])]), name);
        } catch { /* keep existing grants on malformed rows */ }
    }
}

export const MIGRATIONS = [
    {
        version: 1,
        up: (db: any) => {
            console.log('Running Migration v1 (Baseline)...');

            // 1. Settings Table
            db.exec(`
                CREATE TABLE IF NOT EXISTS settings (
                    clinic_name TEXT,
                    doctor_name TEXT,
                    logo_path TEXT,
                    license_key TEXT,
                    drive_tokens TEXT,
                    cloud_clinic_id TEXT,
                    cloud_api_key TEXT,
                    cloud_enabled INTEGER DEFAULT 0
                );
            `);

            // Ensure columns exist (for existing dev DBs that might be partial)
            const settingsCols = ['drive_tokens TEXT', 'clinic_name TEXT', 'doctor_name TEXT', 'cloud_clinic_id TEXT', 'cloud_api_key TEXT', 'cloud_enabled INTEGER DEFAULT 0'];
            settingsCols.forEach(col => {
                try { db.exec(`ALTER TABLE settings ADD COLUMN ${col}`); } catch (e) { }
            });

            // 2. Users Table
            db.exec(`
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT UNIQUE,
                    password TEXT,
                    role TEXT,
                    name TEXT,
                    specialty TEXT,
                    license_number TEXT,
                    active INTEGER DEFAULT 1,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            // Users columns
            const userCols = ['specialty TEXT', 'license_number TEXT'];
            userCols.forEach(col => {
                try { db.exec(`ALTER TABLE users ADD COLUMN ${col}`); } catch (e) { }
            });


            // 3. Patients Table
            db.exec(`
                CREATE TABLE IF NOT EXISTS patients (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    uuid TEXT UNIQUE,
                    name TEXT,
                    mobile TEXT,
                    age INTEGER,
                    gender TEXT,
                    address TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    dob DATE,
                    blood_group TEXT,
                    email TEXT,
                    emergency_contact_name TEXT,
                    emergency_contact_mobile TEXT,
                    street TEXT,
                    city TEXT,
                    state TEXT,
                    zip_code TEXT,
                    insurance_provider TEXT,
                    policy_number TEXT
                );
            `);
            // Patient Add Columns (Legacy safety)
            const patientCols = [
                'dob DATE', 'blood_group TEXT', 'email TEXT',
                'emergency_contact_name TEXT', 'emergency_contact_mobile TEXT',
                'street TEXT', 'city TEXT', 'state TEXT', 'zip_code TEXT',
                'insurance_provider TEXT', 'policy_number TEXT'
            ];
            patientCols.forEach(col => {
                try { db.exec(`ALTER TABLE patients ADD COLUMN ${col}`); } catch (e) { }
            });


            // 4. Visits Table
            db.exec(`
                CREATE TABLE IF NOT EXISTS visits(
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    patient_id INTEGER,
                    doctor_id INTEGER,
                    date DATETIME DEFAULT CURRENT_TIMESTAMP,
                    diagnosis TEXT,
                    prescription_json TEXT,
                    amount_paid REAL,
                    symptoms TEXT,
                    examination_notes TEXT,
                    diagnosis_type TEXT,
                    FOREIGN KEY(patient_id) REFERENCES patients(id),
                    FOREIGN KEY(doctor_id) REFERENCES users(id)
                );
            `);
            // Visit Add Columns (Legacy safety)
            const visitCols = ['doctor_id INTEGER', 'symptoms TEXT', 'examination_notes TEXT', 'diagnosis_type TEXT'];
            visitCols.forEach(col => {
                try { db.exec(`ALTER TABLE visits ADD COLUMN ${col}`); } catch (e) { }
            });


            // 5. Vitals Table
            db.exec(`
                CREATE TABLE IF NOT EXISTS vitals (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    visit_id INTEGER,
                    patient_id INTEGER,
                    height REAL,
                    weight REAL,
                    bmi REAL,
                    temperature REAL,
                    systolic_bp INTEGER,
                    diastolic_bp INTEGER,
                    pulse INTEGER,
                    respiratory_rate INTEGER,
                    spo2 INTEGER,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(visit_id) REFERENCES visits(id) ON DELETE CASCADE,
                    FOREIGN KEY(patient_id) REFERENCES patients(id) ON DELETE CASCADE
                );
            `);

            // 6. Audit Logs
            db.exec(`
                CREATE TABLE IF NOT EXISTS audit_logs(
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    action TEXT,
                    table_name TEXT,
                    record_id INTEGER,
                    user_id INTEGER,
                    details TEXT,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);

            // 7. Patient Queue
            db.exec(`
                CREATE TABLE IF NOT EXISTS patient_queue(
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    patient_id INTEGER,
                    status TEXT DEFAULT 'waiting', --waiting, in-consult, completed
                    priority INTEGER DEFAULT 1, --1: Normal, 2: Emergency
                    check_in_time DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(patient_id) REFERENCES patients(id) on DELETE CASCADE
                );
            `);

            // 8. Appointment Requests
            db.exec(`
                CREATE TABLE IF NOT EXISTS appointment_requests (
                    id TEXT PRIMARY KEY,
                    patient_name TEXT,
                    phone TEXT,
                    date TEXT,
                    time TEXT,
                    reason TEXT,
                    status TEXT DEFAULT 'pending',
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);

            // 9. Appointments
            db.exec(`
                CREATE TABLE IF NOT EXISTS appointments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    patient_id INTEGER,
                    date TEXT,
                    time TEXT,
                    reason TEXT,
                    status TEXT DEFAULT 'CONFIRMED', -- CONFIRMED, CHECKED_IN, CANCELLED, COMPLETED
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(patient_id) REFERENCES patients(id)
                );
            `);

            // Seed Admin (Legacy check inside migration? No, better to do it in EnsureAdminUser logic outside, or here?)
            // Robust approach: Migrations handle Schema. Seeding relies on App Logic or a separate Seed Migration.
            // We left 'ensureAdminUser' in DatabaseService, which is fine.
        }
    },
    {
        version: 2,
        up: (db: any) => {
            console.log('Running Migration v2 (RBAC Roles)...');
            db.exec(`
                CREATE TABLE IF NOT EXISTS roles (
                    name TEXT PRIMARY KEY,
                    permissions TEXT -- JSON array of strings
                );
            `);

            // Seed Default Roles
            const roles = [
                {
                    name: 'doctor',
                    permissions: JSON.stringify([
                        'getPatients', 'savePatient', 'getVisits', 'getAllVisits', 'saveVisit',
                        'getQueue', 'addToQueue', 'removeFromQueue', 'updateQueueStatus',
                        'getDashboardStats', 'getDoctors', 'getPublicSettings'
                    ])
                },
                {
                    name: 'receptionist',
                    permissions: JSON.stringify([
                        'getPatients', 'savePatient',
                        'getQueue', 'addToQueue', 'removeFromQueue', 'updateQueueStatus', 'updateQueueStatusByPatientId', 'getPublicSettings'
                    ])
                },
                {
                    name: 'nurse',
                    permissions: JSON.stringify([
                        'getPatients', 'getQueue', 'updateQueueStatus', 'getPublicSettings'
                    ])
                }
            ];

            const insert = db.prepare('INSERT OR IGNORE INTO roles (name, permissions) VALUES (@name, @permissions)');
            roles.forEach(role => insert.run(role));
        }
    },
    {
        version: 3,
        up: (db: any) => {
            console.log('Running Migration v3 (Staff Fields)...');
            const cols = [
                'mobile TEXT',
                'email TEXT',
                'designation TEXT',
                'joining_date TEXT',
                'address TEXT',
                'emergency_contact_name TEXT',
                'emergency_contact_phone TEXT',
                'password_reset_required INTEGER DEFAULT 0',
                'dob TEXT'
            ];
            cols.forEach(col => {
                try { db.exec(`ALTER TABLE users ADD COLUMN ${col}`); } catch (e) { }
            });
        }
    },
    {
        version: 4,
        up: (db: any) => {
            console.log('Running Migration v4 (Drive & Backup Settings)...');
            const cols = [
                'drive_client_id TEXT',
                'drive_client_secret TEXT',
                'local_backup_path TEXT'
            ];
            cols.forEach(col => {
                try { db.exec(`ALTER TABLE settings ADD COLUMN ${col}`); } catch (e) { console.debug(`[Migration] Column ${col} might already exist.`); }
            });
        }
    },
    {
        version: 5,
        up: (db: any) => {
            console.log('Running Migration v5 (Backup Schedule)...');
            try { db.exec(`ALTER TABLE settings ADD COLUMN backup_schedule TEXT DEFAULT '13:00'`); } catch (e) { console.debug('[Migration] backup_schedule column might already exist.'); }
        }
    },
    {
        version: 6,
        up: (db: any) => {
            console.log('Running Migration v6 (Cloud Backup Schedule)...');
            try { db.exec(`ALTER TABLE settings ADD COLUMN cloud_backup_schedule TEXT DEFAULT '13:00'`); } catch (e) { console.debug('[Migration] cloud_backup_schedule column might already exist.'); }
        }
    },
    {
        version: 7,
        up: (db: any) => {
            console.log('Running Migration v7 (Encounter integrity)...');

            const visitCols = [
                "status TEXT DEFAULT 'finished'",
                'started_at DATETIME',
                'completed_at DATETIME',
                'updated_at DATETIME',
                'queue_entry_id INTEGER',
                'start_request_id TEXT',
                'start_operation TEXT',
                'start_actor_id INTEGER'
            ];
            visitCols.forEach(col => {
                try { db.exec(`ALTER TABLE visits ADD COLUMN ${col}`); } catch (e) { console.debug(`[Migration] visits.${col.split(' ')[0]} might already exist.`); }
            });

            // All records created by earlier versions were persisted as completed history.
            db.exec(`
                UPDATE visits
                SET status = CASE WHEN status = 'in-progress' THEN status ELSE 'finished' END,
                    started_at = COALESCE(started_at, date),
                    completed_at = CASE WHEN status = 'in-progress' THEN completed_at ELSE COALESCE(completed_at, date) END,
                    updated_at = COALESCE(updated_at, date)
                ;

                CREATE UNIQUE INDEX IF NOT EXISTS idx_visits_queue_entry
                    ON visits(queue_entry_id) WHERE queue_entry_id IS NOT NULL;
                CREATE UNIQUE INDEX IF NOT EXISTS idx_visits_start_request
                    ON visits(start_request_id) WHERE start_request_id IS NOT NULL;
                CREATE UNIQUE INDEX IF NOT EXISTS idx_visits_one_active_patient
                    ON visits(patient_id) WHERE status = 'in-progress';
                CREATE INDEX IF NOT EXISTS idx_visits_status_updated
                    ON visits(status, updated_at);

                CREATE TABLE IF NOT EXISTS encounter_requests (
                    request_id TEXT PRIMARY KEY,
                    operation TEXT NOT NULL,
                    encounter_id INTEGER NOT NULL,
                    patient_id INTEGER NOT NULL,
                    queue_entry_id INTEGER NOT NULL,
                    actor_id INTEGER NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(encounter_id) REFERENCES visits(id) ON DELETE CASCADE,
                    FOREIGN KEY(patient_id) REFERENCES patients(id),
                    FOREIGN KEY(queue_entry_id) REFERENCES patient_queue(id),
                    FOREIGN KEY(actor_id) REFERENCES users(id)
                );
                CREATE INDEX IF NOT EXISTS idx_encounter_requests_encounter
                    ON encounter_requests(encounter_id);

                CREATE TRIGGER IF NOT EXISTS trg_visits_queue_link_insert
                BEFORE INSERT ON visits WHEN NEW.queue_entry_id IS NOT NULL
                BEGIN
                    SELECT CASE WHEN NOT EXISTS (
                        SELECT 1 FROM patient_queue q
                        WHERE q.id = NEW.queue_entry_id AND q.patient_id = NEW.patient_id
                    ) THEN RAISE(ABORT, 'Encounter queue entry does not match patient') END;
                END;

                CREATE TRIGGER IF NOT EXISTS trg_visits_queue_link_update
                BEFORE UPDATE OF queue_entry_id, patient_id ON visits WHEN NEW.queue_entry_id IS NOT NULL
                BEGIN
                    SELECT CASE WHEN NOT EXISTS (
                        SELECT 1 FROM patient_queue q
                        WHERE q.id = NEW.queue_entry_id AND q.patient_id = NEW.patient_id
                    ) THEN RAISE(ABORT, 'Encounter queue entry does not match patient') END;
                END;

                CREATE TRIGGER IF NOT EXISTS trg_visits_status_insert
                BEFORE INSERT ON visits
                WHEN NEW.status IS NULL OR NEW.status NOT IN ('in-progress', 'finished')
                BEGIN SELECT RAISE(ABORT, 'Invalid encounter status'); END;

                CREATE TRIGGER IF NOT EXISTS trg_visits_status_update
                BEFORE UPDATE OF status ON visits
                WHEN NEW.status IS NULL OR NEW.status NOT IN ('in-progress', 'finished')
                BEGIN SELECT RAISE(ABORT, 'Invalid encounter status'); END;
            `);

            // Backfill any encounter created by a pre-release v7 build.
            db.exec(`
                INSERT OR IGNORE INTO encounter_requests (
                    request_id, operation, encounter_id, patient_id, queue_entry_id, actor_id
                )
                SELECT start_request_id, COALESCE(start_operation, 'begin'), id,
                       patient_id, queue_entry_id, COALESCE(start_actor_id, doctor_id)
                FROM visits
                WHERE start_request_id IS NOT NULL AND queue_entry_id IS NOT NULL
                  AND COALESCE(start_actor_id, doctor_id) IS NOT NULL
                  AND EXISTS (
                      SELECT 1 FROM patient_queue q
                      WHERE q.id = visits.queue_entry_id AND q.patient_id = visits.patient_id
                  )
                  AND EXISTS (SELECT 1 FROM patients p WHERE p.id = visits.patient_id)
                  AND EXISTS (
                      SELECT 1 FROM users u
                      WHERE u.id = COALESCE(visits.start_actor_id, visits.doctor_id)
                  );
            `);

            // LAN/offline doctors use the same explicit encounter commands as Electron.
            const doctor = db.prepare('SELECT permissions FROM roles WHERE name = ?').get('doctor');
            if (doctor?.permissions) {
                const permissions = new Set<string>(JSON.parse(doctor.permissions));
                [
                    'beginConsultation', 'getActiveConsultation', 'saveConsultationProgress',
                    'completeConsultation', 'postponeConsultation', 'resumeConsultation',
                    'beginNextConsultation'
                ].forEach(permission => permissions.add(permission));
                db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                    .run(JSON.stringify([...permissions]), 'doctor');
            }
        }
    },
    {
        version: 8,
        up: (db: any) => {
            console.log('Running Migration v8 (Credential Rotation Journal)...');
            db.exec(`
                CREATE TABLE IF NOT EXISTS credential_rotation_journal (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    username TEXT NOT NULL,
                    previous_hash TEXT NOT NULL,
                    replacement_hash TEXT NOT NULL,
                    previous_reset_required INTEGER NOT NULL DEFAULT 0,
                    phase TEXT NOT NULL CHECK (phase IN ('prepared', 'applied')),
                    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
            `);
        }
    },
    {
        version: 9,
        up: (db: any) => {
            console.log('Running Migration v9 (Condition and medicine catalogs)...');
            db.exec(`
                CREATE TABLE IF NOT EXISTS condition_catalog (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    active INTEGER NOT NULL DEFAULT 1,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_condition_catalog_active_name
                    ON condition_catalog(name COLLATE NOCASE) WHERE active = 1;

                CREATE TABLE IF NOT EXISTS medicine_catalog (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    form TEXT,
                    dosage TEXT,
                    route TEXT,
                    frequency TEXT,
                    duration TEXT,
                    instruction TEXT,
                    active INTEGER NOT NULL DEFAULT 1,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE UNIQUE INDEX IF NOT EXISTS idx_medicine_catalog_active_name
                    ON medicine_catalog(name COLLATE NOCASE) WHERE active = 1;

                CREATE TABLE IF NOT EXISTS condition_med_presets (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    condition_id INTEGER NOT NULL,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    medicine_id INTEGER,
                    medicine TEXT NOT NULL,
                    form TEXT,
                    dosage TEXT,
                    route TEXT,
                    frequency TEXT,
                    duration TEXT,
                    instruction TEXT,
                    FOREIGN KEY(condition_id) REFERENCES condition_catalog(id) ON DELETE CASCADE,
                    FOREIGN KEY(medicine_id) REFERENCES medicine_catalog(id)
                );
                CREATE INDEX IF NOT EXISTS idx_condition_med_presets_condition
                    ON condition_med_presets(condition_id, sort_order);
            `);

            const doctor = db.prepare('SELECT permissions FROM roles WHERE name = ?').get('doctor');
            if (doctor?.permissions) {
                const permissions = new Set<string>(JSON.parse(doctor.permissions));
                ['searchConditions', 'searchMedicines', 'createCondition', 'createMedicine', 'getConditionMedPresets']
                    .forEach(permission => permissions.add(permission));
                db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                    .run(JSON.stringify([...permissions]), 'doctor');
            }
        }
    },
    {
        version: 10,
        up: (db: any) => {
            console.log('Running Migration v10 (Encounter-Linked Vitals & Observation Model)...');

            db.exec(`
                CREATE TABLE IF NOT EXISTS vitals (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    visit_id INTEGER,
                    patient_id INTEGER,
                    height REAL,
                    weight REAL,
                    bmi REAL,
                    temperature REAL,
                    systolic_bp INTEGER,
                    diastolic_bp INTEGER,
                    pulse INTEGER,
                    respiratory_rate INTEGER,
                    spo2 INTEGER,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(visit_id) REFERENCES visits(id) ON DELETE CASCADE,
                    FOREIGN KEY(patient_id) REFERENCES patients(id) ON DELETE CASCADE
                );
            `);

            const vitalsCols = [
                'effective_time DATETIME DEFAULT CURRENT_TIMESTAMP',
                'recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP',
                'performer_id INTEGER REFERENCES users(id)',
                "status TEXT DEFAULT 'final'",
                'units_json TEXT',
                'queue_entry_id INTEGER REFERENCES patient_queue(id)',
                'replaces_id INTEGER REFERENCES vitals(id)',
                'amendment_reason TEXT',
                'client_request_id TEXT'
            ];
            vitalsCols.forEach(col => {
                try { db.exec(`ALTER TABLE vitals ADD COLUMN ${col}`); } catch (e) { }
            });

            db.exec(`
                UPDATE vitals
                SET effective_time = COALESCE(effective_time, timestamp, CURRENT_TIMESTAMP),
                    recorded_at = COALESCE(recorded_at, timestamp, CURRENT_TIMESTAMP),
                    status = COALESCE(status, 'final'),
                    units_json = COALESCE(units_json, '{"height":"cm","weight":"kg","bmi":"kg/m2","temperature":"°F","systolic_bp":"mmHg","diastolic_bp":"mmHg","pulse":"bpm","respiratory_rate":"bpm","spo2":"%"}')
                WHERE effective_time IS NULL OR recorded_at IS NULL OR status IS NULL OR units_json IS NULL;

                UPDATE vitals
                SET queue_entry_id = (SELECT v.queue_entry_id FROM visits v WHERE v.id = vitals.visit_id)
                WHERE visit_id IS NOT NULL AND queue_entry_id IS NULL;

                CREATE INDEX IF NOT EXISTS idx_vitals_patient_effective
                    ON vitals(patient_id, effective_time);
                CREATE INDEX IF NOT EXISTS idx_vitals_visit
                    ON vitals(visit_id);
                CREATE INDEX IF NOT EXISTS idx_vitals_queue_entry
                    ON vitals(queue_entry_id);
                CREATE INDEX IF NOT EXISTS idx_vitals_replaces
                    ON vitals(replaces_id);
                CREATE INDEX IF NOT EXISTS idx_vitals_request
                    ON vitals(client_request_id) WHERE client_request_id IS NOT NULL;
            `);

            const newPermissions = ['getVitals', 'saveVitals', 'getVitalsHistory', 'getEncounterVitals'];
            ['doctor', 'nurse', 'receptionist'].forEach(roleName => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        newPermissions.forEach(p => permissions.add(p));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 11,
        up: (db: any) => {
            console.log('Running Migration v11 (Clinical Safety, Allergies, Problem List & Actionable Triage)...');

            // 1. patient_allergies
            db.exec(`
                CREATE TABLE IF NOT EXISTS patient_allergies (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
                    substance TEXT NOT NULL,
                    verification_status TEXT DEFAULT 'confirmed',
                    criticality TEXT DEFAULT 'low',
                    severity TEXT DEFAULT 'moderate',
                    reaction TEXT,
                    status TEXT DEFAULT 'active',
                    recorder_id INTEGER REFERENCES users(id),
                    recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    notes TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_patient_allergies_patient
                    ON patient_allergies(patient_id, status);
            `);

            // 2. patient_conditions (Problem list)
            db.exec(`
                CREATE TABLE IF NOT EXISTS patient_conditions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
                    condition_name TEXT NOT NULL,
                    code TEXT,
                    category TEXT DEFAULT 'chronic-problem',
                    clinical_status TEXT DEFAULT 'active',
                    onset_date TEXT,
                    recorder_id INTEGER REFERENCES users(id),
                    recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    notes TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_patient_conditions_patient
                    ON patient_conditions(patient_id, clinical_status);
            `);

            // 3. patient_medications (Active/Current medications)
            db.exec(`
                CREATE TABLE IF NOT EXISTS patient_medications (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
                    medicine_name TEXT NOT NULL,
                    dosage TEXT,
                    frequency TEXT,
                    status TEXT DEFAULT 'active',
                    start_date TEXT,
                    end_date TEXT,
                    recorder_id INTEGER REFERENCES users(id),
                    recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    notes TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_patient_medications_patient
                    ON patient_medications(patient_id, status);
            `);

            // 4. queue_triage_history
            db.exec(`
                CREATE TABLE IF NOT EXISTS queue_triage_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    queue_id INTEGER NOT NULL,
                    previous_priority INTEGER NOT NULL,
                    new_priority INTEGER NOT NULL,
                    urgency_label TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    changed_by INTEGER NOT NULL REFERENCES users(id),
                    changed_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_queue_triage_hist_queue
                    ON queue_triage_history(queue_id);
            `);

            // 5. Enhance visits table for practitioner provenance and allergy overrides
            const visitCols = [
                'author_id INTEGER REFERENCES users(id)',
                'doctor_license_snapshot TEXT',
                'allergy_override_reason TEXT'
            ];
            visitCols.forEach(col => {
                try { db.exec(`ALTER TABLE visits ADD COLUMN ${col}`); } catch (e) { }
            });

            // 6. Enhance patient_queue table for actionable urgency and triage
            const queueCols = [
                'priority INTEGER DEFAULT 4',
                "urgency TEXT DEFAULT 'routine'",
                'triage_notes TEXT',
                'triage_assessor_id INTEGER REFERENCES users(id)',
                'triaged_at DATETIME'
            ];
            queueCols.forEach(col => {
                try { db.exec(`ALTER TABLE patient_queue ADD COLUMN ${col}`); } catch (e) { }
            });

            // Backfill urgency based on existing numeric priority (higher priority number = higher urgency)
            try {
                db.exec(`
                    UPDATE patient_queue
                    SET urgency = CASE
                        WHEN priority >= 4 THEN 'immediate'
                        WHEN priority = 3 THEN 'urgent'
                        WHEN priority = 2 THEN 'priority'
                        ELSE 'routine'
                    END;
                `);
            } catch (e) { }

            // 7. Role permissions update
            const safetyPermissions = [
                'getAllergies', 'saveAllergy', 'deleteAllergy',
                'getConditions', 'saveCondition', 'deleteCondition',
                'getMedications', 'saveMedication', 'deleteMedication',
                'reassessQueueTriage', 'getQueueTriageHistory',
                'getPatientSafetyContext'
            ];
            ['doctor', 'nurse', 'receptionist', 'admin'].forEach(roleName => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        safetyPermissions.forEach(p => permissions.add(p));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 12,
        up: (db: any) => {
            console.log('Running Migration v12 (urgency backfill correction & clinical mutation permissions)...');

            // 1. Correct legacy emergency mapping. Pre-v11 rows never received an
            // explicit triage stamp (triaged_at IS NULL); those with the old
            // Emergency priority (2) were defaulted to the lower 'priority'
            // tier by v11. A legacy Emergency means "needs prompt assessment",
            // which is the 'urgent' tier in the 4-tier system.
            try {
                db.exec(`
                    UPDATE patient_queue SET urgency = 'urgent'
                    WHERE urgency = 'priority' AND priority = 2 AND triaged_at IS NULL;
                `);
            } catch (e) { }

            // 2. Safety net for any row that never received an urgency value.
            try {
                db.exec(`
                    UPDATE patient_queue SET urgency = CASE
                        WHEN priority >= 4 THEN 'immediate'
                        WHEN priority = 3 THEN 'urgent'
                        WHEN priority = 2 THEN 'urgent'
                        ELSE 'routine'
                    END WHERE urgency IS NULL;
                `);
            } catch (e) { }

            // 3. Safety-record mutation is a doctor/admin action (see PRODUCT
            // RBAC). Reads, triage, and the safety context stay available to
            // all clinical roles; only the six mutation methods are revoked
            // from nurse and receptionist.
            const clinicalMutations = [
                'saveAllergy', 'deleteAllergy',
                'saveCondition', 'deleteCondition',
                'saveMedication', 'deleteMedication'
            ];
            ['nurse', 'receptionist'].forEach(roleName => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        clinicalMutations.forEach(p => permissions.delete(p));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 13,
        up: (db: any) => {
            console.log('Running Migration v13 (ABDM gateway settings)...');
            const abdmCols = [
                'abdm_gateway_env TEXT',
                'abdm_client_id TEXT',
                'abdm_client_secret_protected TEXT',
                'abdm_mock INTEGER DEFAULT 1'
            ];
            abdmCols.forEach(col => {
                try { db.exec(`ALTER TABLE settings ADD COLUMN ${col}`); } catch (e) { }
            });
        }
    },
    {
        version: 14,
        up: (db: any) => {
            console.log('Running Migration v14 (patient ABHA link)...');
            ['abha_address TEXT', 'abha_name TEXT'].forEach(col => {
                try { db.exec(`ALTER TABLE patients ADD COLUMN ${col}`); } catch (e) { }
            });
        }
    },
    {
        version: 15,
        up: (db: any) => {
            console.log('Running Migration v15 (ABDM share tokens & facility identity)...');
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_share_tokens (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    token_no INTEGER NOT NULL,
                    token_date TEXT NOT NULL DEFAULT (date('now', 'localtime')),
                    patient_name TEXT NOT NULL,
                    age INTEGER,
                    gender TEXT,
                    mobile TEXT,
                    abha_address TEXT,
                    abha_name TEXT,
                    raw_payload TEXT,
                    status TEXT DEFAULT 'pending',
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    expires_at DATETIME
                );
            `);
            db.exec(`
                CREATE INDEX IF NOT EXISTS idx_abdm_share_tokens_status
                ON abdm_share_tokens(status, token_date);
            `);
            ['abdm_hip_id TEXT', 'abdm_counter_id TEXT'].forEach(col => {
                try { db.exec(`ALTER TABLE settings ADD COLUMN ${col}`); } catch (e) { }
            });
        }
    },
    {
        version: 16,
        up: (db: any) => {
            console.log('Running Migration v16 (share-token LAN grants)...');
            // Browser (LAN) sessions reach the share dock through /api/ipc,
            // which enforces DB role permissions. Grant the three share
            // methods to desk roles; nurses keep the two read methods.
            const grants: Record<string, string[]> = {
                doctor: ['abdmGetShareTokens', 'findPatientByAbha', 'abdmAcceptShareToken'],
                receptionist: ['abdmGetShareTokens', 'findPatientByAbha', 'abdmAcceptShareToken'],
                admin: ['abdmGetShareTokens', 'findPatientByAbha', 'abdmAcceptShareToken'],
                nurse: ['abdmGetShareTokens', 'findPatientByAbha']
            };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 17,
        up: (db: any) => {
            console.log('Running Migration v17 (ABHA uniqueness & LAN grants)...');
            // Reconcile pre-existing case-insensitive duplicates before the
            // unique index lands: keep the lowest-id holder, clear the rest.
            // Clearing is safe here because the address stays on the kept row.
            try {
                const dupes = (db.prepare(`
                    SELECT LOWER(abha_address) AS key, COUNT(*) AS n FROM patients
                    WHERE abha_address IS NOT NULL GROUP BY key HAVING n > 1
                `).all() || []);
                if (dupes.length > 0) {
                    console.log(`[Migration v17] Reconciling ${dupes.length} duplicated health ID(s); keeping the earliest record.`);
                }
                db.exec(`
                    UPDATE patients SET abha_address = NULL, abha_name = NULL
                    WHERE abha_address IS NOT NULL AND id NOT IN (
                        SELECT MIN(id) FROM patients
                        WHERE abha_address IS NOT NULL GROUP BY LOWER(abha_address)
                    );
                `);
            } catch (e) {
                console.error('[Migration v17] Duplicate reconciliation failed:', e);
            }
            // One health ID belongs to exactly one patient (case-insensitive);
            // unlinked rows are unaffected by the partial index.
            try {
                db.exec(`
                    CREATE UNIQUE INDEX IF NOT EXISTS idx_patients_abha_unique
                    ON patients(LOWER(abha_address)) WHERE abha_address IS NOT NULL;
                `);
            } catch (e) { }
            // Browser (LAN) sessions reach ABDM flows through /api/ipc, which
            // enforces DB role permissions.
            const grants: Record<string, string[]> = {
                doctor: [
                    'abdmGetConfig', 'abdmAbhaLookup', 'abdmAbhaRequestOtp',
                    'abdmAbhaConfirmOtp', 'abdmAbhaCard', 'abdmLinkAbha'
                ],
                receptionist: [
                    'abdmGetConfig', 'abdmAbhaLookup', 'abdmAbhaRequestOtp',
                    'abdmAbhaConfirmOtp', 'abdmAbhaCard', 'abdmLinkAbha'
                ],
                admin: [
                    'abdmGetConfig', 'abdmSaveConfig', 'abdmSetSecret',
                    'abdmTestConnectivity', 'abdmSimulateShare',
                    'abdmAbhaLookup', 'abdmAbhaRequestOtp', 'abdmAbhaConfirmOtp',
                    'abdmAbhaCard', 'abdmLinkAbha'
                ],
                nurse: ['abdmGetConfig', 'abdmAbhaLookup', 'abdmAbhaCard']
            };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 18,
        up: (db: any) => {
            console.log('Running Migration v18 (atomic check-in LAN grant)...');
            ['doctor', 'receptionist', 'admin'].forEach(roleName => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        permissions.add('abdmAcceptShareTokenAndCheckIn');
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 19,
        up: (db: any) => {
            console.log('Running Migration v19 (facility and practitioner registry identity)...');
            ['abdm_hfr_id TEXT', 'abdm_hpr_id TEXT'].forEach(col => {
                try { db.exec(`ALTER TABLE settings ADD COLUMN ${col}`); } catch (e) { }
            });
        }
    },
    {
        version: 20,
        up: (db: any) => {
            console.log('Running Migration v20 (care context linking and callback inbox)...');
            try { db.exec(`ALTER TABLE visits ADD COLUMN care_context_ref TEXT`); } catch (e) { }
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_inbox (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    kind TEXT NOT NULL,
                    payload TEXT,
                    status TEXT DEFAULT 'pending',
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`
                CREATE UNIQUE INDEX IF NOT EXISTS idx_visits_care_context_ref
                ON visits(care_context_ref) WHERE care_context_ref IS NOT NULL;
            `);
            db.exec(`
                CREATE INDEX IF NOT EXISTS idx_abdm_inbox_status
                ON abdm_inbox(status, created_at);
            `);
        }
    },
    {
        version: 21,
        up: (db: any) => {
            console.log('Running Migration v21 (inbox LAN grants)...');
            const grants: Record<string, string[]> = {
                doctor: ['abdmGetInbox', 'abdmAckInbox'],
                receptionist: ['abdmGetInbox', 'abdmAckInbox'],
                admin: ['abdmGetInbox', 'abdmAckInbox'],
                nurse: ['abdmGetInbox']
            };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 22,
        up: (db: any) => {
            console.log('Running Migration v22 (transfer endpoint and recipient key)...');
            ['abdm_hip_endpoint TEXT', 'abdm_recipient_key TEXT'].forEach(col => {
                try { db.exec(`ALTER TABLE settings ADD COLUMN ${col}`); } catch (e) { }
            });
        }
    },
    {
        version: 23,
        up: (db: any) => {
            console.log('Running Migration v23 (transfer grants, callback secret, per-doctor registry)...');
            ['abdm_callback_secret TEXT'].forEach(col => {
                try { db.exec(`ALTER TABLE settings ADD COLUMN ${col}`); } catch (e) { }
            });
            try { db.exec(`ALTER TABLE users ADD COLUMN abdm_hpr_id TEXT`); } catch (e) { }
            const grants: Record<string, string[]> = {
                doctor: ['abdmTransferBundle'],
                admin: ['abdmTransferBundle']
            };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 24,
        up: (db: any) => {
            console.log('Running Migration v24 (care context sequence)...');
            // Per-year counters independent of deletable visit rows, so a
            // deleted encounter can never cause its reference to be reused.
            db.exec(`
                CREATE TABLE IF NOT EXISTS care_context_seq (
                    year INTEGER PRIMARY KEY,
                    last_no INTEGER NOT NULL DEFAULT 0
                );
            `);
            try {
                db.exec(`
                    INSERT INTO care_context_seq (year, last_no)
                    SELECT CAST(SUBSTR(care_context_ref, 4, 4) AS INTEGER) AS year,
                           MAX(CAST(SUBSTR(care_context_ref, 9) AS INTEGER)) AS last_no
                    FROM visits WHERE care_context_ref LIKE 'OP-%'
                    GROUP BY year
                    ON CONFLICT(year) DO UPDATE SET last_no = MAX(last_no, excluded.last_no);
                `);
            } catch (e) { }
        }
    },
    {
        version: 25,
        up: (db: any) => {
            console.log('Running Migration v25 (record deletes are admin-only)...');
            // Destructive record deletes must never sit on desk-role grants.
            // No shipped seed grants them today; this strips them wherever a
            // dirty roles row carries them, so the server 403s non-admins.
            const recordDeletes = ['deletePatient', 'deleteVisit', 'deleteUser'];
            ['doctor', 'nurse', 'receptionist'].forEach(roleName => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        recordDeletes.forEach(p => permissions.delete(p));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 26,
        up: (db: any) => {
            console.log('Running Migration v26 (profile-login LAN grants)...');
            // LAN sessions enforce DB role permissions; grant the profile-login
            // OTP methods to the same desk roles the Electron gate allows.
            const grants: Record<string, string[]> = {
                doctor: ['abdmAbhaRequestLoginOtp', 'abdmAbhaConfirmLoginOtp'],
                receptionist: ['abdmAbhaRequestLoginOtp', 'abdmAbhaConfirmLoginOtp'],
                admin: ['abdmAbhaRequestLoginOtp', 'abdmAbhaConfirmLoginOtp']
            };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 27,
        up: (db: any) => {
            console.log('Running Migration v27 (HIU consent store and keypair)...');
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_consents (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    patient_id INTEGER,
                    abha_address TEXT NOT NULL,
                    hi_types TEXT NOT NULL DEFAULT '[]',
                    date_from TEXT,
                    date_to TEXT,
                    status TEXT NOT NULL DEFAULT 'requested',
                    gateway_request_id TEXT UNIQUE,
                    consent_handle TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_fetched_records (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    consent_id INTEGER REFERENCES abdm_consents(id),
                    patient_id INTEGER,
                    care_context_ref TEXT,
                    bundle_json TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'cached',
                    fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    expires_at DATETIME
                );
            `);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_abdm_consents_patient ON abdm_consents(patient_id, status);`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_abdm_fetched_patient ON abdm_fetched_records(patient_id, status);`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_abdm_fetched_expiry ON abdm_fetched_records(expires_at);`);
            ['abdm_hiu_private_protected TEXT', 'abdm_hiu_public_key TEXT'].forEach(col => {
                try { db.exec(`ALTER TABLE settings ADD COLUMN ${col}`); } catch (e) { }
            });
            // LAN sessions enforce DB role permissions; the HIU public key is
            // needed wherever intake runs (desk roles), never secret.
            const grants: Record<string, string[]> = {
                doctor: ['abdmHiuGetPublicKey'],
                receptionist: ['abdmHiuGetPublicKey'],
                admin: ['abdmHiuGetPublicKey']
            };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 28,
        up: (db: any) => {
            console.log('Running Migration v28 (consent notify dedupe and HIU grants)...');
            try { db.exec(`ALTER TABLE abdm_inbox ADD COLUMN request_id TEXT`); } catch (e) { }
            try {
                db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_abdm_inbox_dedupe
                    ON abdm_inbox(kind, request_id) WHERE request_id IS NOT NULL;`);
            } catch (e) { }
            // Content-hash delivery key: retried pushes land idempotently.
            try { db.exec(`ALTER TABLE abdm_fetched_records ADD COLUMN bundle_sha256 TEXT`); } catch (e) { }
            try {
                db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_abdm_fetched_delivery
                    ON abdm_fetched_records(consent_id, bundle_sha256);`);
            } catch (e) { }
            // Consent requests and record fetches are clinical acts
            // (doctor/admin); reads stay available to the desk incl. nurses.
            const grants: Record<string, string[]> = {
                doctor: ['abdmHiuRequestConsent', 'abdmHiuGetConsents', 'abdmHiuFetchRecords'],
                receptionist: ['abdmHiuGetConsents'],
                admin: ['abdmHiuRequestConsent', 'abdmHiuGetConsents', 'abdmHiuFetchRecords'],
                nurse: ['abdmHiuGetConsents']
            };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 29,
        up: (db: any) => {
            console.log('Running Migration v29 (external-records read and clear grants)...');
            // Reading outside records follows the inbox read split; clearing
            // the cache is a clinical act (doctor/admin only).
            const grants: Record<string, string[]> = {
                doctor: ['abdmHiuGetExternalRecords', 'abdmHiuClearExternalRecords'],
                receptionist: ['abdmHiuGetExternalRecords'],
                admin: ['abdmHiuGetExternalRecords', 'abdmHiuClearExternalRecords'],
                nurse: ['abdmHiuGetExternalRecords']
            };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 30,
        up: (db: any) => {
            console.log('Running Migration v30 (external medication import grant)...');
            // Importing outside meds mutates the active list: clinical act.
            const grants: Record<string, string[]> = {
                doctor: ['abdmHiuImportMedication'],
                admin: ['abdmHiuImportMedication']
            };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 31,
        up: (db: any) => {
            console.log('Running Migration v31 (per-user permission overrides)...');
            // Fine-grained deltas over the role baseline: one row grants or
            // forbids a single action for a single user. Reason is mandatory
            // (ABDM audit needs who allowed what and why). Effective access =
            // role permits, plus user allows, minus user forbids; default deny.
            db.exec(`
                CREATE TABLE IF NOT EXISTS user_permission_overrides (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    action TEXT NOT NULL,
                    effect TEXT NOT NULL DEFAULT 'allow'
                        CHECK(effect IN ('allow', 'forbid')),
                    reason TEXT NOT NULL DEFAULT '',
                    granted_by INTEGER REFERENCES users(id),
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE(user_id, action)
                );
            `);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_user_overrides_user
                ON user_permission_overrides(user_id);`);
        }
    },
    {
        version: 32,
        up: (db: any) => {
            console.log('Running Migration v32 (desk read and check-in grants)...');
            // Close the gap between what desk UIs call and what the roles
            // table grants, so central permission enforcement cannot break
            // legitimate flows: dashboard stats, appointment check-in, and
            // visit reads for every desk role. Destructive and secret
            // methods stay admin-only by omission.
            const grants: Record<string, string[]> = {
                doctor: ['getDashboardStats', 'getAppointments', 'saveAppointment', 'getVisits'],
                receptionist: ['getDashboardStats', 'getAppointments', 'saveAppointment', 'getVisits'],
                nurse: ['getDashboardStats', 'getAppointments', 'saveAppointment', 'getVisits']
            };
            grantRoleMethods(db, grants);
        }
    },
    {
        version: 33,
        up: (db: any) => {
            console.log('Running Migration v33 (patient-detail, all-visits, and request reads)...');
            // PR96 review (P1): central enforcement guards getPatientById,
            // getAllVisits, and getAppointmentRequests, but no seed or v32
            // grant covers them. Patient details, the Visits page, and the
            // dashboard call these for every desk role, so denying them
            // breaks legitimate flows. updateAppointmentRequestStatus is
            // included: the online-booking Accept flow creates the
            // appointment before marking the request accepted, so denying
            // the status update leaves the request pending and a retry
            // creates a duplicate appointment. Additive (not a v32 edit)
            // so clinics that already applied v32 are repaired too.
            const grants: Record<string, string[]> = {
                doctor: ['getPatientById', 'getAllVisits', 'getAppointmentRequests', 'updateAppointmentRequestStatus'],
                receptionist: ['getPatientById', 'getAllVisits', 'getAppointmentRequests', 'updateAppointmentRequestStatus'],
                nurse: ['getPatientById', 'getAllVisits', 'getAppointmentRequests', 'updateAppointmentRequestStatus']
            };
            grantRoleMethods(db, grants);
        }
    },
    {
        version: 34,
        up: (db: any) => {
            console.log('Running Migration v34 (app metadata store)...');
            // Generic key-value store for clinic-level state that is not
            // settings (demo-seed snapshot, feature flags). Keeps seed
            // tracking out of the settings whitelist.
            db.exec(`
                CREATE TABLE IF NOT EXISTS app_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
            `);
        }
    },
    {
        version: 35,
        up: (db: any) => {
            console.log('Running Migration v35 (patient identity: MRN, DOB estimate, merge link)...');
            try { db.exec('ALTER TABLE patients ADD COLUMN mrn TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE patients ADD COLUMN dob_estimated INTEGER NOT NULL DEFAULT 0'); } catch (e) { }
            try { db.exec('ALTER TABLE patients ADD COLUMN merged_into INTEGER NULL'); } catch (e) { }
            // Backfill clinic MRNs for existing rows before the unique index.
            // PREFIX-<rowid offset, zero-padded to at least 6>: immutable and
            // collision-free by construction (rowids are unique; the width
            // grows rather than wrapping past 900k rows).
            db.exec(`UPDATE patients SET mrn = 'ND-' || printf('%06d', 100000 + id)
                WHERE mrn IS NULL OR mrn = ''`);
            db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_patients_mrn ON patients(mrn)');
            // Configurable MRN prefix for newly registered patients.
            try { db.exec(`ALTER TABLE settings ADD COLUMN mrn_prefix TEXT DEFAULT 'ND'`); } catch (e) { }
            // Duplicate-warning search rides the registration flow desk roles
            // already hold (getPatients/savePatient).
            grantRoleMethods(db, {
                doctor: ['findDuplicateCandidates'],
                receptionist: ['findDuplicateCandidates']
            });
        }
    },
    {
        version: 36,
        up: (db: any) => {
            console.log('Running Migration v36 (patient merge ledger)...');
            // Reversible merge ledger: every moved row recorded so unmerge
            // replays exactly. Merge itself is doctor/admin-only (grants).
            db.exec(`
                CREATE TABLE IF NOT EXISTS patient_merges (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    survivor_id INTEGER NOT NULL,
                    duplicate_id INTEGER NOT NULL,
                    reason TEXT NOT NULL,
                    merged_by INTEGER NULL,
                    moved_abha_address TEXT NULL,
                    moved_abha_name TEXT NULL,
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    undone_at TEXT NULL
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS patient_merge_items (
                    merge_id INTEGER NOT NULL,
                    table_name TEXT NOT NULL,
                    id_column TEXT NOT NULL DEFAULT 'id',
                    row_id TEXT NOT NULL
                );
            `);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_merge_items_merge
                ON patient_merge_items(merge_id)`);
            grantRoleMethods(db, {
                doctor: ['previewPatientMerge', 'mergePatients', 'unmergePatients'],
                admin: ['previewPatientMerge', 'mergePatients', 'unmergePatients']
            });
        }
    },
    {
        version: 37,
        up: (db: any) => {            console.log('Running Migration v37 (billing ledger)...');
            // Immutable money trail: invoices with charge lines, payments as
            // append-only rows (refunds/reversals are rows, never edits),
            // receipt identity per payment. Corrections never overwrite.
            db.exec(`
                CREATE TABLE IF NOT EXISTS invoices (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    number TEXT UNIQUE,
                    visit_id INTEGER NOT NULL,
                    patient_id INTEGER NOT NULL,
                    status TEXT NOT NULL DEFAULT 'unpaid',
                    subtotal REAL NOT NULL DEFAULT 0,
                    discount REAL NOT NULL DEFAULT 0,
                    tax REAL NOT NULL DEFAULT 0,
                    total REAL NOT NULL DEFAULT 0,
                    void_reason TEXT NULL,
                    created_by INTEGER NULL,
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS invoice_items (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    invoice_id INTEGER NOT NULL,
                    description TEXT NOT NULL,
                    quantity REAL NOT NULL DEFAULT 1,
                    rate REAL NOT NULL DEFAULT 0,
                    amount REAL NOT NULL DEFAULT 0
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS payments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    receipt_no TEXT UNIQUE,
                    invoice_id INTEGER NOT NULL,
                    kind TEXT NOT NULL DEFAULT 'payment',
                    amount REAL NOT NULL DEFAULT 0,
                    method TEXT NOT NULL DEFAULT 'cash',
                    reference TEXT NULL,
                    reason TEXT NULL,
                    reversal_of INTEGER NULL,
                    client_key TEXT UNIQUE NULL,
                    received_by INTEGER NULL,
                    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_number ON invoices(number)`);
            db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_receipt ON payments(receipt_no)`);
            try { db.exec(`ALTER TABLE settings ADD COLUMN consultation_fee REAL DEFAULT 0`); } catch (e) { }
            const billing = ['getInvoice', 'getVisitInvoices', 'createInvoice',
                'recordPayment', 'refundPayment', 'voidInvoice'];
            grantRoleMethods(db, {
                doctor: billing,
                receptionist: billing,
                admin: billing
            });
        }
    },
    {
        version: 38,
        up: (db: any) => {
            console.log('Running Migration v38 (record lifecycle: archive, correction)...');
            // Soft lifecycle instead of hard deletes: charts deactivate with
            // reason, visits mark entered-in-error with reason. Rows stay
            // for history, audit, and merges; purge is a separate op.
            try { db.exec('ALTER TABLE patients ADD COLUMN active INTEGER NOT NULL DEFAULT 1'); } catch (e) { }
            try { db.exec('ALTER TABLE patients ADD COLUMN archive_reason TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE visits ADD COLUMN correction_reason TEXT'); } catch (e) { }
            // Encounter-integrity triggers whitelist statuses: admit the
            // entered-in-error lifecycle state alongside in-progress/finished.
            db.exec('DROP TRIGGER IF EXISTS trg_visits_status_insert');
            db.exec('DROP TRIGGER IF EXISTS trg_visits_status_update');
            db.exec(`
                CREATE TRIGGER trg_visits_status_insert
                BEFORE INSERT ON visits
                WHEN NEW.status IS NULL OR NEW.status NOT IN ('in-progress', 'finished', 'entered-in-error')
                BEGIN SELECT RAISE(ABORT, 'Invalid encounter status'); END;
            `);
            db.exec(`
                CREATE TRIGGER trg_visits_status_update
                BEFORE UPDATE OF status ON visits
                WHEN NEW.status IS NULL OR NEW.status NOT IN ('in-progress', 'finished', 'entered-in-error')
                BEGIN SELECT RAISE(ABORT, 'Invalid encounter status'); END;
            `);
            const deskLifecycle = ['archivePatient', 'unarchivePatient', 'getArchivedPatients'];
            const clinicalCorrection = ['markVisitEnteredInError'];
            grantRoleMethods(db, {
                doctor: [...deskLifecycle, ...clinicalCorrection],
                receptionist: [...deskLifecycle],
                admin: [...deskLifecycle, ...clinicalCorrection, 'purgeUser']
            });
        }
    },
    {
        version: 39,
        up: (db: any) => {
            console.log('Running Migration v39 (flexible patient identifiers)...');
            // Multi-system identifiers (issue #55): one chart can carry a
            // clinic MRN, an ABHA number / address, insurance and free-form
            // ids at once. Single-column patients.mrn / abha_address stay
            // as the fast path; this table is the extensible registry.
            db.exec(`
                CREATE TABLE IF NOT EXISTS patient_identifiers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    patient_id INTEGER NOT NULL REFERENCES patients(id),
                    system TEXT NOT NULL,
                    type_code TEXT,
                    value TEXT NOT NULL,
                    is_primary INTEGER NOT NULL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_patient_identifiers_system_value
                ON patient_identifiers(system, value);`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_patient_identifiers_patient
                ON patient_identifiers(patient_id);`);
            // Nationally-unique ABHA number column on the chart itself.
            try { db.exec('ALTER TABLE patients ADD COLUMN abha_number TEXT'); } catch (e) { }
            db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_patients_abha_number
                ON patients(abha_number) WHERE abha_number IS NOT NULL;`);
            // Backfill the registry from the fast-path columns so search
            // and duplicate detection see one source of truth.
            db.exec(`
                INSERT OR IGNORE INTO patient_identifiers (patient_id, system, value, is_primary)
                SELECT id, 'mrn', mrn, 1 FROM patients
                WHERE mrn IS NOT NULL AND mrn != '';
            `);
            db.exec(`
                INSERT OR IGNORE INTO patient_identifiers (patient_id, system, value, is_primary)
                SELECT id, 'abha-address', abha_address, 0 FROM patients
                WHERE abha_address IS NOT NULL AND abha_address != '';
            `);
            const identifierMethods = ['getIdentifiers', 'saveIdentifier', 'deleteIdentifier'];
            grantRoleMethods(db, {
                doctor: identifierMethods,
                receptionist: identifierMethods,
                admin: identifierMethods
            });
        }
    },
    {
        version: 40,
        up: (db: any) => {
            console.log('Running Migration v40 (catalog enrichment: generics, ICD-10)...');
            // NMC generic-first prescribing (issue #56): catalog rows carry
            // the generic composition alongside the brand, and conditions
            // carry ICD-10. SNOMED columns exist for future mapping; seeds
            // leave them NULL rather than guess codes.
            try { db.exec('ALTER TABLE medicine_catalog ADD COLUMN generic_name TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE medicine_catalog ADD COLUMN brand_name TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE medicine_catalog ADD COLUMN snomed_form_code TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE medicine_catalog ADD COLUMN snomed_route_code TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE condition_catalog ADD COLUMN icd10_code TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE condition_catalog ADD COLUMN snomed_code TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE condition_catalog ADD COLUMN icd11_code TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE condition_catalog ADD COLUMN icd11_uri TEXT'); } catch (e) { }
            const insertCondition = db.prepare(`INSERT OR IGNORE INTO condition_catalog
                (name, icd10_code, icd11_code, icd11_uri, active, created_at, updated_at)
                VALUES (?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`);
            const stampCondition = db.prepare(`UPDATE condition_catalog
                SET icd10_code = ?, icd11_code = ?, icd11_uri = ?
                WHERE name = ? AND (icd11_code IS NULL OR icd11_code = '')`);
            for (const [name, icd10, icd11, uri] of SEED_CONDITIONS) {
                insertCondition.run(name, icd10, icd11, uri);
                stampCondition.run(icd10, icd11, uri, name);
            }
            const insertMedicine = db.prepare(`INSERT OR IGNORE INTO medicine_catalog
                (name, generic_name, brand_name, form, dosage, route, frequency, duration, instruction,
                 active, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`);
            const stampMedicine = db.prepare(`UPDATE medicine_catalog
                SET generic_name = ?, brand_name = ? WHERE name = ? AND (generic_name IS NULL OR generic_name = '')`);
            for (const [name, generic, brand, form, dosage] of SEED_MEDICINES) {
                insertMedicine.run(name, generic, brand, form, dosage, 'Oral', '1-0-1', '3 days', 'After Food');
                stampMedicine.run(generic, brand, name);
            }
            // NLEM 2022 generics (384): every essential generic exists as a
            // searchable row even without brand or strength detail. Curated
            // rows above win on detail; this only fills the gaps.
            const ensureNlem = db.prepare(`INSERT OR IGNORE INTO medicine_catalog
                (name, generic_name, active, created_at, updated_at)
                VALUES (?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`);
            for (const generic of NLEM_2022_GENERICS) {
                ensureNlem.run(generic, generic);
            }
        }
    },
    {
        version: 41,
        up: (db: any) => {
            console.log('Running Migration v41 (practice standards profile)...');
            try { db.exec(`ALTER TABLE settings ADD COLUMN standards_mode TEXT DEFAULT '${PRACTICE_PROFILE_DEFAULT}'`); } catch (e) { }
            try {
                db.exec(`UPDATE settings SET standards_mode = '${PRACTICE_PROFILE_DEFAULT}'
                    WHERE standards_mode IS NULL OR standards_mode = ''`);
            } catch (e) { /* partial DBs (migration-compat tests) may lack settings */ }
        }
    },
    {
        version: 42,
        up: (db: any) => {
            console.log('Running Migration v42 (appointment lifecycle)...');
            // Lifecycle columns on the existing bookings table: reasoned
            // terminals, preserved originals, practitioner, and links to
            // the queue entry and visit an appointment produces.
            const cols = [
                'status_reason TEXT', 'original_date TEXT', 'original_time TEXT',
                'doctor_id INTEGER', 'queue_entry_id INTEGER', 'visit_id INTEGER'
            ];
            for (const col of cols) {
                try { db.exec(`ALTER TABLE appointments ADD COLUMN ${col}`); } catch (e) { }
            }
            // Append-only history: every transition with actor and reason.
            db.exec(`
                CREATE TABLE IF NOT EXISTS appointment_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    appointment_id INTEGER NOT NULL REFERENCES appointments(id),
                    from_status TEXT,
                    to_status TEXT NOT NULL,
                    reason TEXT,
                    actor_id INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_appointment_history_appointment
                ON appointment_history(appointment_id);`);
            // Normalize the legacy uppercase statuses into the lifecycle set.
            const legacy: Record<string, string> = {
                CONFIRMED: 'confirmed', CHECKED_IN: 'arrived',
                CANCELLED: 'cancelled', COMPLETED: 'fulfilled'
            };
            for (const [from, to] of Object.entries(legacy)) {
                try { db.exec(`UPDATE appointments SET status = '${to}' WHERE status = '${from}'`); } catch (e) { }
            }
            // Backfill originals where the booking was never rescheduled.
            try {
                db.exec(`UPDATE appointments SET original_date = date
                    WHERE original_date IS NULL OR original_date = ''`);
                db.exec(`UPDATE appointments SET original_time = time
                    WHERE original_time IS NULL OR original_time = ''`);
            } catch (e) { }
            const appointmentMethods = ['getAppointments', 'saveAppointment', 'transitionAppointment', 'getAppointmentHistory', 'detectConflicts', 'checkInAppointment'];
            const clinicalAppointmentMethods = [...appointmentMethods, 'fulfillAppointment'];
            grantRoleMethods(db, {
                doctor: clinicalAppointmentMethods,
                receptionist: appointmentMethods,
                admin: clinicalAppointmentMethods
            });
        }
    },
    {
        version: 43,
        up: (db: any) => {
            console.log('Running Migration v43 (appointment lookup grants)...');
            // Read-only links the day view and chart need: booking for a
            // finished visit, and bookings for a patient. Nurses hold no
            // lifecycle grants (v42 stands); these reads are desk-wide.
            grantRoleMethods(db, {
                doctor: ['getAppointmentByVisit', 'getAppointmentsByPatient'],
                receptionist: ['getAppointmentByVisit', 'getAppointmentsByPatient'],
                nurse: ['getAppointmentByVisit', 'getAppointmentsByPatient'],
                admin: ['getAppointmentByVisit', 'getAppointmentsByPatient']
            });
        }
    },
    {
        version: 44,
        up: (db: any) => {
            console.log('Running Migration v44 (cloud device pairing)...');
            // This computer's NalamDesk Cloud identity (#154): one row. Private
            // keys are wrapped by the OS keychain before they are stored here.
            db.exec(`
                CREATE TABLE IF NOT EXISTS cloud_device (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    state TEXT NOT NULL CHECK (state IN ('requested', 'paired', 'revoked')),
                    hfr_id TEXT NOT NULL,
                    request_id TEXT,
                    request_expires_at INTEGER,
                    device_id TEXT,
                    clinic_id TEXT,
                    data_push_url TEXT,
                    label TEXT NOT NULL,
                    signing_public TEXT NOT NULL,
                    signing_private_protected TEXT NOT NULL,
                    signing_created_at INTEGER NOT NULL,
                    previous_signing_public TEXT,
                    previous_signing_private_protected TEXT,
                    sealing_public TEXT NOT NULL,
                    sealing_private_protected TEXT NOT NULL,
                    paired_at INTEGER,
                    revoked_reason TEXT,
                    updated_at INTEGER NOT NULL
                )
            `);
            // The old cloud sync used a shared app secret and a per-clinic API
            // key; both are gone. Online booking is listed again after pairing.
            try {
                db.exec('UPDATE settings SET cloud_api_key = NULL, cloud_clinic_id = NULL, cloud_enabled = 0');
            } catch (e) { }
        }
    },
    {
        version: 45,
        up: (db: any) => {
            console.log('Running Migration v45 (cloud mailbox and doorbell)...');
            // The doorbell's IoT Core identity (#155), on the cloud_device row.
            for (const column of ['iot_private_protected', 'iot_public', 'iot_certificate_pem', 'iot_endpoint', 'iot_topic', 'iot_client_id']) {
                try {
                    db.exec(`ALTER TABLE cloud_device ADD COLUMN ${column} TEXT`);
                } catch (e) { }
            }
            // ABDM callbacks and HIU data pushes opened from the mailbox, for
            // the ABDM flows to process (#160). The ID is the mailbox item ID.
            // Its own table: v20's abdm_inbox holds the older callback queue.
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_mailbox (
                    id TEXT PRIMARY KEY,
                    type TEXT NOT NULL CHECK (type IN ('abdm-callback', 'abdm-data-push')),
                    path TEXT,
                    request_id TEXT,
                    received_at TEXT,
                    payload TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'processed', 'failed')),
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_abdm_mailbox_status ON abdm_mailbox(status, created_at);
                CREATE INDEX IF NOT EXISTS idx_abdm_mailbox_request ON abdm_mailbox(request_id);
            `);
        }
    },
    {
        version: 46,
        up: (db: any) => {
            console.log('Running Migration v46 (ABDM callbacks through the relay)...');
            // Callbacks now arrive sealed through the relay (#160), so the
            // shared password senders used to present is no longer kept.
            try {
                db.exec('UPDATE settings SET abdm_callback_secret = NULL');
            } catch (e) { }
        }
    },
    {
        version: 47,
        up: (db: any) => {
            console.log('Running Migration v47 (ABDM through the relay)...');
            // The relay holds the only ABDM credentials (#160): clear the
            // Client ID and keychain-wrapped secret from existing installs,
            // with the gateway choice the relay now makes. The mock switch is
            // reset so a paired computer reaches ABDM unless an admin turns
            // the mock back on.
            try {
                db.exec(`UPDATE settings SET abdm_client_id = NULL, abdm_client_secret_protected = NULL,
                    abdm_gateway_env = NULL, abdm_mock = NULL`);
            } catch (e) { }
        }
    },
    {
        version: 48,
        up: (db: any) => {
            console.log('Running Migration v48 (live HIU consent through the relay)...');
            // The consent manager names a request with its own ID (on-init);
            // a grant carries one consent artefact per HIP, each fetched and
            // asked for records on its own (#164).
            try { db.exec('ALTER TABLE abdm_consents ADD COLUMN consent_request_id TEXT'); } catch (e) { }
            try { db.exec('ALTER TABLE abdm_consents ADD COLUMN error TEXT'); } catch (e) { }
            db.exec(`CREATE INDEX IF NOT EXISTS idx_abdm_consents_cm_request ON abdm_consents(consent_request_id);`);
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_hiu_artefacts (
                    id TEXT PRIMARY KEY,
                    consent_id INTEGER NOT NULL REFERENCES abdm_consents(id),
                    status TEXT NOT NULL DEFAULT 'granted',
                    hip_id TEXT,
                    date_from TEXT,
                    date_to TEXT,
                    data_erase_at TEXT,
                    fetch_request_id TEXT,
                    hi_request_id TEXT,
                    transaction_id TEXT,
                    transfer_status TEXT,
                    error TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_abdm_hiu_artefacts_consent ON abdm_hiu_artefacts(consent_id);`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_abdm_hiu_artefacts_fetch ON abdm_hiu_artefacts(fetch_request_id);`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_abdm_hiu_artefacts_hi ON abdm_hiu_artefacts(hi_request_id);`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_abdm_hiu_artefacts_txn ON abdm_hiu_artefacts(transaction_id);`);
        }
    },
    {
        version: 49,
        up: (db: any) => {
            console.log('Running Migration v49 (ABDM HIP linking, consent and data push)...');
            // HIP flows through the relay (#163): which visits are linked to
            // which health ID, OTP link requests from the patient's app,
            // consent artefacts the patient granted to other facilities, and
            // the link token and link calls this clinic sends.
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_hip_links (
                    care_context_ref TEXT NOT NULL,
                    abha_address TEXT NOT NULL,
                    patient_id INTEGER,
                    via TEXT NOT NULL,
                    linked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    -- A visit belongs to one patient, so it links to one health ID.
                    PRIMARY KEY (care_context_ref)
                );
            `);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_abdm_hip_links_abha ON abdm_hip_links(abha_address);`);
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_hip_link_requests (
                    link_ref TEXT PRIMARY KEY,
                    transaction_id TEXT,
                    abha_address TEXT NOT NULL,
                    patient_id INTEGER NOT NULL,
                    care_context_refs TEXT NOT NULL,
                    otp_hash TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'pending',
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_hip_consents (
                    consent_id TEXT PRIMARY KEY,
                    status TEXT NOT NULL,
                    abha_address TEXT,
                    hi_types TEXT NOT NULL DEFAULT '[]',
                    care_context_refs TEXT NOT NULL DEFAULT '[]',
                    date_from TEXT,
                    date_to TEXT,
                    data_erase_at TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_hip_requests (
                    request_id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    abha_address TEXT NOT NULL,
                    patient_id INTEGER,
                    care_context_refs TEXT NOT NULL DEFAULT '[]',
                    status TEXT NOT NULL DEFAULT 'sent',
                    error TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);
            // A patient app may only start linking for the patient its
            // discovery matched, under the same health ID.
            db.exec(`
                CREATE TABLE IF NOT EXISTS abdm_hip_discoveries (
                    transaction_id TEXT PRIMARY KEY,
                    abha_address TEXT NOT NULL,
                    patient_id INTEGER NOT NULL,
                    discovered_at INTEGER NOT NULL
                );
            `);
            // Linking a visit to the patient's health ID is a clinical act.
            const grants: Record<string, string[]> = { doctor: ['abdmHipLinkVisit'], admin: ['abdmHipLinkVisit'] };
            Object.entries(grants).forEach(([roleName, methods]) => {
                try {
                    const role = db.prepare('SELECT permissions FROM roles WHERE name = ?').get(roleName);
                    if (role?.permissions) {
                        const permissions = new Set<string>(JSON.parse(role.permissions));
                        methods.forEach((m) => permissions.add(m));
                        db.prepare('UPDATE roles SET permissions = ? WHERE name = ?')
                            .run(JSON.stringify([...permissions]), roleName);
                    }
                } catch (e) { }
            });
        }
    },
    {
        version: 50,
        up: (db: any) => {
            console.log('Running Migration v50 (prescription orders)...');
            // Finished visits carry their prescription as a medication order
            // (#20): a durable number, status, requester and authored time,
            // one row per line. A correction cancels the old version and
            // points the new one at it; prints keep what was on the paper.
            db.exec(`
                CREATE TABLE IF NOT EXISTS prescriptions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    rx_number TEXT UNIQUE,
                    visit_id INTEGER NOT NULL REFERENCES visits(id) ON DELETE CASCADE,
                    patient_id INTEGER NOT NULL,
                    requester_id INTEGER NOT NULL,
                    requester_snapshot TEXT,
                    status TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active', 'cancelled', 'entered-in-error')),
                    intent TEXT NOT NULL DEFAULT 'order',
                    version INTEGER NOT NULL DEFAULT 1,
                    replaces_id INTEGER REFERENCES prescriptions(id),
                    status_reason TEXT,
                    status_changed_at TEXT,
                    status_changed_by INTEGER,
                    authored_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                );
            `);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_prescriptions_visit ON prescriptions(visit_id, status);`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_prescriptions_patient ON prescriptions(patient_id, status);`);
            // At most one active version per visit.
            db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_prescriptions_one_active
                ON prescriptions(visit_id) WHERE status = 'active';`);
            db.exec(`
                CREATE TABLE IF NOT EXISTS prescription_items (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    prescription_id INTEGER NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
                    line_no INTEGER NOT NULL,
                    medicine TEXT NOT NULL,
                    medicine_id INTEGER,
                    generic_name TEXT,
                    brand_name TEXT,
                    free_text INTEGER NOT NULL DEFAULT 0,
                    form TEXT NOT NULL,
                    dosage TEXT NOT NULL,
                    route TEXT NOT NULL,
                    frequency TEXT NOT NULL,
                    duration TEXT NOT NULL,
                    instruction TEXT,
                    quantity REAL,
                    quantity_unit TEXT,
                    quantity_derived INTEGER NOT NULL DEFAULT 0,
                    refills INTEGER NOT NULL DEFAULT 0,
                    UNIQUE (prescription_id, line_no)
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS prescription_prints (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    prescription_id INTEGER NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
                    copy_number INTEGER NOT NULL,
                    printed_by INTEGER,
                    snapshot_json TEXT NOT NULL,
                    printed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (prescription_id, copy_number)
                );
            `);
            // Anyone on the care team may hand the patient the paper;
            // only clinicians cancel.
            const careTeam = ['getVisitPrescriptions', 'recordPrescriptionPrint'];
            grantRoleMethods(db, {
                doctor: [...careTeam, 'cancelPrescription'],
                nurse: careTeam,
                receptionist: careTeam,
                admin: [...careTeam, 'cancelPrescription']
            });
        }
    },
    {
        version: 51,
        up: (db: any) => migrateOrganisationsAndFacilities(db)
    },
    {
        version: 52,
        up: (db: any) => {
            console.log('Running Migration v52 (server network and auth)...');
            // NalamDesk Server (#193). Secrets kept in the vault (the
            // session signing key), one-time join codes, joined computers
            // with revocable credentials, and refreshable user sessions
            // bound to a computer. Only hashes of codes and tokens are kept.
            // Times are epoch milliseconds.
            db.exec(`
                CREATE TABLE IF NOT EXISTS server_secrets (
                    name TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS join_codes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    code_hash TEXT NOT NULL UNIQUE,
                    device_name TEXT,
                    created_by INTEGER,
                    created_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    used_at INTEGER,
                    used_by_device TEXT,
                    revoked_at INTEGER
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS joined_devices (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    credential_hash TEXT NOT NULL,
                    joined_at INTEGER NOT NULL,
                    join_code_id INTEGER REFERENCES join_codes(id),
                    join_ip TEXT,
                    last_seen_at INTEGER,
                    last_ip TEXT,
                    revoked_at INTEGER,
                    revoked_by INTEGER
                );
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS server_sessions (
                    id TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    device_id TEXT REFERENCES joined_devices(id),
                    facility_id INTEGER,
                    refresh_hash TEXT NOT NULL,
                    credential_stamp TEXT,
                    ip TEXT,
                    created_at INTEGER NOT NULL,
                    last_used_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    absolute_expires_at INTEGER NOT NULL,
                    revoked_at INTEGER,
                    revoked_reason TEXT
                );
            `);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_server_sessions_device ON server_sessions(device_id);`);
            db.exec(`CREATE INDEX IF NOT EXISTS idx_server_sessions_user ON server_sessions(user_id);`);
            // The audit trail names the computer as well as the user.
            try { db.exec(`ALTER TABLE audit_logs ADD COLUMN device_id TEXT`); } catch (e) { }
        }
    },
    {
        version: 53,
        up: (db: any) => keepOrgAdminOnRoleEdits(db)
    },
    {
        version: 54,
        up: (db: any) => migrateCloudDevicePerFacility(db)
    },
    {
        version: 55,
        up: (db: any) => {
            // Google Drive backup is retired: the Drive tokens and client
            // secret are no longer used, so they leave the vault. The client
            // ID stays only so Settings can tell the admin, once.
            if (!tableExists(db, 'settings')) return;
            for (const column of ['drive_tokens', 'drive_client_secret']) {
                try { db.exec(`UPDATE settings SET ${column} = NULL`); } catch { /* column absent */ }
            }
        }
    },
    {
        version: 56,
        up: (db: any) => {
            // HIU consents, their artefacts and the records fetched under them
            // belong to the facility that asked (its HIU ID); existing rows to facility 1.
            for (const table of HIU_FACILITY_TABLES) {
                if (!tableExists(db, table)) continue;
                addColumn(db, table, 'facility_id INTEGER NOT NULL DEFAULT 1');
                db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_facility ON ${table}(facility_id)`);
            }
        }
    },
    {
        version: 57,
        up: (db: any) => migrateDailyQueueTokens(db)
    },
    {
        version: 58,
        up: (db: any) => removeFacilityOnlyAdminGrants(db)
    },
    {
        version: 59,
        up: (db: any) => {
            // Follow-ups: "review after" dates the doctor sets during a
            // consultation, kept apart from visits so closing one never
            // touches a signed encounter. One row per visit.
            db.exec(`
                CREATE TABLE IF NOT EXISTS follow_ups (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    visit_id INTEGER NOT NULL UNIQUE,
                    patient_id INTEGER NOT NULL,
                    facility_id INTEGER NOT NULL DEFAULT 1,
                    due_date TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed')),
                    close_reason TEXT,
                    closed_by INTEGER,
                    closed_at DATETIME,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(visit_id) REFERENCES visits(id),
                    FOREIGN KEY(patient_id) REFERENCES patients(id)
                )
            `);
            db.exec('CREATE INDEX IF NOT EXISTS idx_follow_ups_due ON follow_ups(facility_id, status, due_date)');
            if (tableExists(db, 'roles')) {
                grantRoleMethods(db, {
                    admin: ['getFollowUps', 'closeFollowUp'],
                    doctor: ['getFollowUps', 'closeFollowUp'],
                    receptionist: ['getFollowUps', 'closeFollowUp'],
                    nurse: ['getFollowUps']
                });
            }
        }
    },
    {
        version: 60,
        up: (db: any) => {
            // Investigations: tests ordered during a consultation and their
            // results, entered when the report comes back. Kept apart from
            // visits so results can arrive after the visit is signed.
            db.exec(`
                CREATE TABLE IF NOT EXISTS lab_orders (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    visit_id INTEGER NOT NULL,
                    patient_id INTEGER NOT NULL,
                    facility_id INTEGER NOT NULL DEFAULT 1,
                    test_code TEXT NOT NULL,
                    test_name TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'ordered' CHECK (status IN ('ordered', 'resulted', 'cancelled')),
                    ordered_by INTEGER,
                    ordered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    resulted_by INTEGER,
                    resulted_at DATETIME,
                    result_note TEXT,
                    cancel_reason TEXT,
                    UNIQUE (visit_id, test_code),
                    FOREIGN KEY(visit_id) REFERENCES visits(id),
                    FOREIGN KEY(patient_id) REFERENCES patients(id)
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS lab_results (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    order_id INTEGER NOT NULL,
                    patient_id INTEGER NOT NULL,
                    analyte_code TEXT NOT NULL,
                    analyte_name TEXT NOT NULL,
                    value_num REAL,
                    value_text TEXT,
                    unit TEXT,
                    ref_low REAL,
                    ref_high REAL,
                    flag TEXT CHECK (flag IN ('H', 'L') OR flag IS NULL),
                    recorded_by INTEGER,
                    recorded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    UNIQUE (order_id, analyte_code),
                    FOREIGN KEY(order_id) REFERENCES lab_orders(id)
                )
            `);
            db.exec('CREATE INDEX IF NOT EXISTS idx_lab_orders_patient ON lab_orders(patient_id, ordered_at)');
            db.exec('CREATE INDEX IF NOT EXISTS idx_lab_results_trend ON lab_results(patient_id, analyte_code, recorded_at)');
            if (tableExists(db, 'roles')) {
                grantRoleMethods(db, {
                    admin: ['getLabOrders', 'saveLabResults', 'cancelLabOrder'],
                    doctor: ['getLabOrders', 'saveLabResults', 'cancelLabOrder'],
                    nurse: ['getLabOrders', 'saveLabResults'],
                    receptionist: ['getLabOrders']
                });
            }
        }
    },
    {
        version: 61,
        up: (db: any) => {
            // Pharmacy stock for dispensing clinics: batches with expiry and
            // price, and an append-only ledger of every movement. On-hand is
            // kept on the batch for speed and always equals its moves' sum.
            db.exec(`
                CREATE TABLE IF NOT EXISTS stock_batches (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    facility_id INTEGER NOT NULL DEFAULT 1,
                    medicine_id INTEGER,
                    medicine_name TEXT NOT NULL,
                    batch_no TEXT NOT NULL,
                    expiry_date TEXT NOT NULL,
                    unit TEXT NOT NULL DEFAULT 'unit',
                    qty_on_hand INTEGER NOT NULL DEFAULT 0 CHECK (qty_on_hand >= 0),
                    mrp REAL NOT NULL DEFAULT 0,
                    cost REAL,
                    supplier TEXT,
                    received_by INTEGER,
                    received_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(medicine_id) REFERENCES medicine_catalog(id)
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS stock_moves (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    batch_id INTEGER NOT NULL,
                    facility_id INTEGER NOT NULL DEFAULT 1,
                    kind TEXT NOT NULL CHECK (kind IN ('receive', 'dispense', 'adjust')),
                    qty INTEGER NOT NULL,
                    reason TEXT,
                    visit_id INTEGER,
                    patient_id INTEGER,
                    created_by INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(batch_id) REFERENCES stock_batches(id)
                )
            `);
            db.exec(`
                CREATE TABLE IF NOT EXISTS stock_reorder_levels (
                    facility_id INTEGER NOT NULL DEFAULT 1,
                    medicine_key TEXT NOT NULL,
                    reorder_level INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (facility_id, medicine_key)
                )
            `);
            db.exec('CREATE INDEX IF NOT EXISTS idx_stock_batches_medicine ON stock_batches(facility_id, medicine_id, expiry_date)');
            db.exec('CREATE INDEX IF NOT EXISTS idx_stock_moves_visit ON stock_moves(visit_id)');
            if (tableExists(db, 'roles')) {
                const all = ['getStock', 'getDispensePlan', 'dispenseVisit'];
                grantRoleMethods(db, {
                    admin: [...all, 'receiveStock', 'adjustStock', 'setReorderLevel'],
                    doctor: [...all, 'receiveStock', 'adjustStock', 'setReorderLevel'],
                    receptionist: all,
                    nurse: ['getStock']
                });
            }
        }
    },
    {
        version: 62,
        up: (db: any) => {
            // #264: v47 cleared abdm_mock on the rows it found, but installs
            // created after it got the v13 column default (1) on their first
            // settings row, which reads as "an admin forced the mock" and kept
            // paired computers off ABDM. Clear it once more; an admin who wants
            // the mock while paired ticks it again in Settings → ABDM.
            try { db.exec('UPDATE settings SET abdm_mock = NULL WHERE abdm_mock = 1'); } catch (e) { }
        }
    },
    {
        version: 63,
        up: (db: any) => {
            // Health IDs linked after v39 never reached the chart's
            // identifier list; copy them in.
            db.exec(`
                INSERT OR IGNORE INTO patient_identifiers (patient_id, system, value, is_primary)
                SELECT id, 'abha-address', LOWER(abha_address), 0 FROM patients
                WHERE abha_address LIKE '%@%'
                  AND NOT EXISTS (SELECT 1 FROM patient_identifiers i WHERE i.patient_id = patients.id
                      AND i.system = 'abha-address' AND LOWER(i.value) = LOWER(patients.abha_address));
                INSERT OR IGNORE INTO patient_identifiers (patient_id, system, value, is_primary)
                SELECT id, 'abha-number', abha_number, 0 FROM patients
                WHERE abha_number IS NOT NULL AND abha_number != '';
            `);
        }
    },
    {
        version: 64,
        up: (db: any) => {
            // ABHA steps after creation and search by mobile, for the desk roles.
            const methods = ['abdmAbhaContactOtp',
                'abdmAbhaVerifyContact',
                'abdmAbhaSuggest',
                'abdmAbhaSetAddress',
                'abdmAbhaFindByMobile',
                'abdmAbhaFoundOtp'];
            grantRoleMethods(db, { doctor: methods, receptionist: methods, admin: methods });
        }
    },
    {
        version: 65,
        up: (db: any) => {
            // The read behind the billing screens, for the roles that bill.
            const methods = ['getBillingVisits'];
            grantRoleMethods(db, { doctor: methods, receptionist: methods, admin: methods });
        }
    },
    {
        version: 66,
        up: (db: any) => {
            // Lab values typed on the wrong chart leave lab_results but stay on
            // record here, so nothing that reads results can show them again.
            db.exec(`
                CREATE TABLE IF NOT EXISTS lab_result_errors (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    order_id INTEGER NOT NULL,
                    patient_id INTEGER NOT NULL,
                    reason TEXT NOT NULL,
                    marked_by INTEGER,
                    marked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    results_json TEXT NOT NULL,
                    result_note TEXT,
                    resulted_by INTEGER,
                    resulted_at DATETIME
                )
            `);
            db.exec('CREATE INDEX IF NOT EXISTS idx_lab_result_errors_patient ON lab_result_errors(patient_id, order_id)');
            if (tableExists(db, 'roles')) {
                // Whoever can type results in can take them back out.
                const methods = ['markLabResultsEnteredInError'];
                grantRoleMethods(db, { admin: methods, doctor: methods, nurse: methods });
            }
        }
    },
    {
        version: 67,
        up: (db: any) => {
            // Each joined computer's own public key, by its SHA-256. Remote
            // access will ask the computer to prove this key before it reaches
            // the server; it is registered over the clinic network.
            try {
                db.exec(`ALTER TABLE joined_devices ADD COLUMN public_key_sha256 TEXT`);
            } catch (e) {
                if (!/duplicate column/i.test((e as Error).message)) throw e;
            }
        }
    },
    {
        version: 68,
        up: (db: any) => {
            // A join link's one-time key: the computer proving it may join
            // through the relay, where short codes are refused.
            try {
                db.exec(`ALTER TABLE join_codes ADD COLUMN client_key_sha256 TEXT`);
            } catch (e) {
                if (!/duplicate column/i.test((e as Error).message)) throw e;
            }
        }
    },
    {
        version: 69,
        up: (db: any) => {
            // The one computer of a clinic with sealed records that does ABDM
            // and online booking for the others. Nothing else reads it.
            db.exec(`
                CREATE TABLE IF NOT EXISTS sealed_connector (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    device_id TEXT NOT NULL,
                    label TEXT NOT NULL,
                    chosen_by INTEGER,
                    chosen_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
        }
    },
    {
        version: 70,
        up: (db: any) => {
            // What staff call each device of a clinic with sealed records. It
            // lives in the records, so the service never sees it.
            db.exec(`
                CREATE TABLE IF NOT EXISTS sealed_device_name (
                    device_id TEXT PRIMARY KEY,
                    label TEXT NOT NULL,
                    named_by INTEGER,
                    named_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
        }
    },
    {
        version: 71,
        up: (db: any) => {
            // Each facility's NalamBook page and opening hours, as JSON
            // (shared/booking-profile.ts).
            if (tableExists(db, 'facilities')) addColumn(db, 'facilities', 'booking_profile TEXT');
        }
    },
    {
        version: 72,
        up: (db: any) => {
            // So a patient's cancellation or change of time finds the
            // appointment an online request became.
            if (!tableExists(db, 'appointment_requests')) return;
            addColumn(db, 'appointment_requests', 'appointment_id INTEGER');
            addColumn(db, 'appointment_requests', 'replaces TEXT');
            // Link requests accepted before now to the appointment each one
            // made: same phone, facility, date and time.
            if (!tableExists(db, 'appointments') || !tableExists(db, 'patients')) return;
            db.exec(`
                UPDATE appointment_requests SET appointment_id = (
                    SELECT a.id FROM appointments a JOIN patients p ON p.id = a.patient_id
                    WHERE p.mobile = appointment_requests.phone AND a.facility_id = appointment_requests.facility_id
                        AND a.date = appointment_requests.date AND a.time = appointment_requests.time
                    ORDER BY a.id DESC LIMIT 1)
                WHERE status = 'accepted' AND appointment_id IS NULL
            `);
        }
    },
    {
        version: 73,
        up: (db: any) => {
            // In-app notifications, one row per person, so each has their own
            // unread mark. A consent remembers who asked and the named doctor.
            if (tableExists(db, 'abdm_consents')) {
                addColumn(db, 'abdm_consents', 'requested_by INTEGER');
                addColumn(db, 'abdm_consents', 'doctor_id INTEGER');
            }
            db.exec(`
                CREATE TABLE IF NOT EXISTS user_notifications (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    facility_id INTEGER NOT NULL,
                    kind TEXT NOT NULL,
                    consent_id INTEGER NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    read_at DATETIME,
                    UNIQUE (user_id, kind, consent_id)
                );
                CREATE INDEX IF NOT EXISTS idx_user_notifications ON user_notifications(user_id, facility_id, created_at);
            `);
        }
    },
    {
        version: 74,
        up: (db: any) => {
            // The record types the patient granted, which can be fewer than
            // the ones asked for.
            if (tableExists(db, 'abdm_hiu_artefacts')) addColumn(db, 'abdm_hiu_artefacts', 'hi_types TEXT');
        }
    }
];

/**
 * Migration v58: admin is organisation-wide. An `admin` grant at one
 * facility held by someone who is not an organisation admin gave them
 * admin powers that reached every facility (staff, roles, settings). Those
 * grants are removed and each removal is audited, so an organisation admin
 * can make the person an organisation admin or give them another role.
 */
export function removeFacilityOnlyAdminGrants(db: any) {
    if (!tableExists(db, 'user_facility_roles') || !tableExists(db, 'users')) return;
    const userColumns = new Set((db.prepare('PRAGMA table_info(users)').all() as any[]).map(c => c.name));
    if (!userColumns.has('org_admin')) return;
    const hasUsername = userColumns.has('username');
    const rows = db.prepare(`SELECT r.user_id, r.facility_id, ${hasUsername ? 'u.username' : 'u.id'} AS username, f.code FROM user_facility_roles r
        JOIN users u ON u.id = r.user_id
        LEFT JOIN facilities f ON f.id = r.facility_id
        WHERE r.role = 'admin' AND COALESCE(u.org_admin, 0) <> 1`).all() as Array<{ user_id: number; facility_id: number; username: string; code: string | null }>;
    const audit = tableExists(db, 'audit_logs')
        ? db.prepare(`INSERT INTO audit_logs (action, table_name, record_id, user_id, details, facility_id)
            VALUES ('FACILITY_ROLE_REVOKE', 'user_facility_roles', ?, NULL, ?, ?)`)
        : null;
    for (const row of rows) {
        db.prepare(`DELETE FROM user_facility_roles WHERE user_id = ? AND facility_id = ? AND role = 'admin'`)
            .run(row.user_id, row.facility_id);
        audit?.run(row.user_id, `Removed ${row.username}'s admin role at ${row.code ?? row.facility_id}: admin is organisation-wide now. `
            + 'Make them an organisation admin or give them another role.', row.facility_id);
    }
}

/** Read methods for the home-page queue board and the completed-per-day history. */
export const QUEUE_TOKEN_READ_METHODS = ['getQueueBoard', 'getQueueHistory'];

/**
 * Migration v57: daily queue token numbers. Each queue entry gets a number
 * that starts at 1 every day (the clinic computer's local date) in each
 * facility. Existing entries are numbered in arrival order so today's board
 * and the history pages read the same as new ones.
 */
function migrateDailyQueueTokens(db: any) {
    if (!tableExists(db, 'patient_queue')) return;
    addColumn(db, 'patient_queue', 'token_no INTEGER');
    addColumn(db, 'patient_queue', 'token_date TEXT');
    const columns = (db.prepare('PRAGMA table_info(patient_queue)').all() as Array<{ name: string }>).map((c) => c.name);
    const rows = !columns.includes('check_in_time') ? [] : db.prepare(`SELECT id, COALESCE(facility_id, 1) AS facility_id,
            date(check_in_time, 'localtime') AS day
        FROM patient_queue WHERE token_no IS NULL
        ORDER BY check_in_time ASC, id ASC`).all() as Array<{ id: number; facility_id: number; day: string | null }>;
    const highest = db.prepare(`SELECT COALESCE(MAX(token_no), 0) AS n FROM patient_queue
        WHERE COALESCE(facility_id, 1) = ? AND token_date = ?`);
    const stamp = db.prepare('UPDATE patient_queue SET token_no = ?, token_date = ? WHERE id = ?');
    const next = new Map<string, number>();
    for (const row of rows) {
        if (!row.day) continue;
        const key = `${row.facility_id}|${row.day}`;
        const n = (next.get(key) ?? Number(highest.get(row.facility_id, row.day).n)) + 1;
        next.set(key, n);
        stamp.run(n, row.day, row.id);
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_patient_queue_daily_token
        ON patient_queue(facility_id, token_date, token_no) WHERE token_no IS NOT NULL`);
    grantRoleMethods(db, {
        doctor: QUEUE_TOKEN_READ_METHODS,
        receptionist: QUEUE_TOKEN_READ_METHODS,
        nurse: QUEUE_TOKEN_READ_METHODS,
        admin: QUEUE_TOKEN_READ_METHODS
    });
}

/** HIU tables scoped to the requesting facility by migration v56. */
export const HIU_FACILITY_TABLES = ['abdm_consents', 'abdm_hiu_artefacts', 'abdm_fetched_records'];

/** Facility-scoped operational tables (#195); existing rows land in facility 1. */
export const FACILITY_SCOPED_TABLES = [
    'patient_queue', 'appointments', 'appointment_requests', 'visits',
    'invoices', 'payments', 'encounter_requests', 'abdm_share_tokens',
    'abdm_hip_links', 'abdm_hip_link_requests', 'abdm_hip_consents',
    'abdm_hip_requests', 'abdm_hip_discoveries', 'abdm_inbox', 'abdm_mailbox',
    'cloud_device'
];

/** The facility settings columns as migration v51 created them. */
const V51_FACILITY_SETTING_COLUMNS: Readonly<Record<string, string>> = {
    clinic_name: 'name',
    doctor_name: 'doctor_name',
    logo_path: 'logo_path',
    consultation_fee: 'consultation_fee',
    abdm_hip_id: 'abdm_hip_id',
    abdm_counter_id: 'abdm_counter_id',
    abdm_hfr_id: 'abdm_hfr_id',
    abdm_hpr_id: 'abdm_hpr_id',
    abdm_hip_endpoint: 'abdm_hip_endpoint',
    abdm_recipient_key: 'abdm_recipient_key'
};

/**
 * Settings columns that belong to a facility rather than the organisation.
 * `settings` stays the organisation row; these now live on `facilities`.
 * Keys are the settings names callers use; values are facility columns.
 * v54 (#215) adds the online-booking listing, which each paired facility has.
 */
export const FACILITY_SETTING_COLUMNS: Record<string, string> = {
    ...V51_FACILITY_SETTING_COLUMNS,
    cloud_enabled: 'cloud_enabled',
    cloud_clinic_id: 'cloud_clinic_id'
};

function tableExists(db: any, name: string): boolean {
    return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function addColumn(db: any, table: string, column: string) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`); } catch (e) { /* already present */ }
}

/**
 * Migration v51: organisation -> facility -> department (#195, ADR 0001).
 * One vault is one organisation (the `settings` row). Every existing vault
 * becomes a single `clinic` facility (id 1, code MAIN) with one General OPD
 * department (id 1), and every operational row is stamped with facility 1,
 * so single-clinic installs behave exactly as before.
 */
function migrateOrganisationsAndFacilities(db: any) {
    console.log('Running Migration v51 (organisations and facilities)...');
    const hasSettings = tableExists(db, 'settings');
    const hasUsers = tableExists(db, 'users')
        && (db.prepare('PRAGMA table_info(users)').all() as any[]).some(c => c.name === 'role');
    if (hasSettings) addColumn(db, 'settings', 'organisation_name TEXT');

    db.exec(`
        CREATE TABLE IF NOT EXISTS facilities (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            code TEXT NOT NULL UNIQUE COLLATE NOCASE,
            name TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL DEFAULT 'clinic' CHECK (kind IN ('clinic', 'hospital')),
            active INTEGER NOT NULL DEFAULT 1,
            doctor_name TEXT,
            logo_path TEXT,
            address TEXT,
            phone TEXT,
            consultation_fee REAL DEFAULT 0,
            abdm_hfr_id TEXT,
            abdm_hip_id TEXT,
            abdm_counter_id TEXT,
            abdm_hpr_id TEXT,
            abdm_hip_endpoint TEXT,
            abdm_recipient_key TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
    `);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_facilities_hfr ON facilities(abdm_hfr_id)
        WHERE abdm_hfr_id IS NOT NULL AND abdm_hfr_id <> ''`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_facilities_hip ON facilities(abdm_hip_id)
        WHERE abdm_hip_id IS NOT NULL AND abdm_hip_id <> ''`);

    db.exec(`
        CREATE TABLE IF NOT EXISTS departments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            facility_id INTEGER NOT NULL REFERENCES facilities(id),
            code TEXT NOT NULL COLLATE NOCASE,
            name TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'opd'
                CHECK (kind IN ('opd', 'ipd', 'emergency', 'diagnostics', 'pharmacy', 'other')),
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (facility_id, code)
        );
    `);

    db.exec(`
        CREATE TABLE IF NOT EXISTS user_facility_roles (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            facility_id INTEGER NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
            role TEXT NOT NULL,
            granted_by INTEGER REFERENCES users(id),
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, facility_id)
        );
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_user_facility_roles_facility
        ON user_facility_roles(facility_id)`);

    // Gap-free per-facility counters (invoice, receipt), same pattern as care_context_seq.
    db.exec(`
        CREATE TABLE IF NOT EXISTS facility_sequences (
            facility_id INTEGER NOT NULL REFERENCES facilities(id),
            kind TEXT NOT NULL,
            period TEXT NOT NULL DEFAULT '',
            last_no INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (facility_id, kind, period)
        );
    `);

    // Inpatient structure; screens and admissions arrive with the IPD milestone.
    db.exec(`
        CREATE TABLE IF NOT EXISTS wards (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            facility_id INTEGER NOT NULL REFERENCES facilities(id),
            department_id INTEGER REFERENCES departments(id),
            name TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'general',
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (facility_id, name)
        );
    `);
    db.exec(`
        CREATE TABLE IF NOT EXISTS beds (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ward_id INTEGER NOT NULL REFERENCES wards(id),
            code TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'available'
                CHECK (status IN ('available', 'occupied', 'cleaning', 'blocked')),
            active INTEGER NOT NULL DEFAULT 1,
            UNIQUE (ward_id, code)
        );
    `);

    // Facility 1 takes the clinic's identity, letterhead and ABDM HIP fields.
    const settings = (hasSettings ? db.prepare('SELECT * FROM settings LIMIT 1').get() ?? {} : {}) as Record<string, any>;
    const facilityColumns = Object.values(V51_FACILITY_SETTING_COLUMNS);
    const values = Object.keys(V51_FACILITY_SETTING_COLUMNS).map(key => {
        const value = settings[key];
        if (key === 'clinic_name') return value ?? '';
        if (key === 'consultation_fee') return Number(value || 0);
        return value ?? null;
    });
    db.prepare(`INSERT OR IGNORE INTO facilities (id, code, kind, ${facilityColumns.join(', ')})
        VALUES (1, 'MAIN', 'clinic', ${facilityColumns.map(() => '?').join(', ')})`).run(...values);
    db.prepare(`INSERT OR IGNORE INTO departments (id, facility_id, code, name, kind)
        VALUES (1, 1, 'OPD', 'General OPD', 'opd')`).run();
    if (hasSettings) {
        db.exec(`UPDATE settings SET organisation_name = clinic_name
            WHERE organisation_name IS NULL OR organisation_name = ''`);
    }

    for (const table of FACILITY_SCOPED_TABLES) {
        if (!tableExists(db, table)) continue;
        // SQLite cannot add a REFERENCES column with a non-null default;
        // DatabaseService enforces the facility reference.
        addColumn(db, table, 'facility_id INTEGER NOT NULL DEFAULT 1');
    }
    for (const table of ['patient_queue', 'appointments', 'visits']) {
        if (!tableExists(db, table)) continue;
        addColumn(db, table, 'department_id INTEGER');
        db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_facility ON ${table}(facility_id, department_id)`);
    }
    if (tableExists(db, 'invoices')) db.exec(`CREATE INDEX IF NOT EXISTS idx_invoices_facility ON invoices(facility_id, created_at)`);
    if (tableExists(db, 'payments')) db.exec(`CREATE INDEX IF NOT EXISTS idx_payments_facility ON payments(facility_id, created_at)`);
    if (tableExists(db, 'cloud_device')) db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_device_facility ON cloud_device(facility_id)`);
    if (tableExists(db, 'visits')) addColumn(db, 'visits', `encounter_class TEXT NOT NULL DEFAULT 'OPD' CHECK (encounter_class IN ('OPD', 'IPD', 'EMER'))`);
    if (tableExists(db, 'audit_logs')) addColumn(db, 'audit_logs', 'facility_id INTEGER');
    if (!hasUsers) return;

    // Roles move to per-facility grants; admins become organisation admins.
    addColumn(db, 'users', 'org_admin INTEGER NOT NULL DEFAULT 0');
    db.exec(`UPDATE users SET org_admin = 1 WHERE role = 'admin'`);
    db.exec(`INSERT OR IGNORE INTO user_facility_roles (user_id, facility_id, role)
        SELECT id, 1, role FROM users WHERE role IS NOT NULL AND role <> ''`);
    // Until staff management grants roles per facility, a single-facility
    // vault mirrors users.role into its facility-1 grant automatically.
    for (const [name, event] of [['insert', 'INSERT'], ['update', 'UPDATE OF role']]) {
        db.exec(`
            CREATE TRIGGER IF NOT EXISTS trg_users_role_mirror_${name}
            AFTER ${event} ON users
            WHEN NEW.role IS NOT NULL AND NEW.role <> '' AND (SELECT COUNT(*) FROM facilities) = 1
            BEGIN
                INSERT OR REPLACE INTO user_facility_roles (user_id, facility_id, role) VALUES (NEW.id, 1, NEW.role);
                UPDATE users SET org_admin = (NEW.role = 'admin') WHERE id = NEW.id;
            END;
        `);
    }
}

/**
 * Migration v53 (#214): organisation admin is now set explicitly (Settings →
 * Facilities), so a role edit must not recompute it. In a one-facility vault
 * the mirror still copies users.role into the facility-1 grant, and promoting
 * someone to admin still makes them an organisation admin, but a role edit
 * never removes organisation admin (only Settings → Facilities does, with its
 * last-admin guard).
 */
function keepOrgAdminOnRoleEdits(db: any) {
    if (!tableExists(db, 'users') || !tableExists(db, 'user_facility_roles')) return;
    db.exec('DROP TRIGGER IF EXISTS trg_users_role_mirror_update');
    db.exec(`
        CREATE TRIGGER trg_users_role_mirror_update
        AFTER UPDATE OF role ON users
        WHEN NEW.role IS NOT NULL AND NEW.role <> '' AND (SELECT COUNT(*) FROM facilities) = 1
        BEGIN
            INSERT OR REPLACE INTO user_facility_roles (user_id, facility_id, role) VALUES (NEW.id, 1, NEW.role);
            UPDATE users SET org_admin = 1
                WHERE id = NEW.id AND NEW.role = 'admin' AND COALESCE(OLD.role, '') <> 'admin';
        END;
    `);
}

/** The `cloud_device` columns after v45, in table order, less v44's `id`. */
const CLOUD_DEVICE_COLUMNS = [
    'state', 'hfr_id', 'request_id', 'request_expires_at', 'device_id', 'clinic_id', 'data_push_url', 'label',
    'signing_public', 'signing_private_protected', 'signing_created_at', 'previous_signing_public',
    'previous_signing_private_protected', 'sealing_public', 'sealing_private_protected', 'paired_at',
    'revoked_reason', 'updated_at', 'iot_private_protected', 'iot_public', 'iot_certificate_pem', 'iot_endpoint',
    'iot_topic', 'iot_client_id'
];

/**
 * Migration v54 (#215): each facility pairs with NalamDesk Cloud on its own
 * HFR ID, so `cloud_device` is keyed by facility instead of the single
 * `id = 1` row. The existing row (if any) is facility 1's, as v51 stamped
 * it, and keeps its keys, device ID and mailbox, so a paired clinic stays
 * paired. The online-booking listing moves from the organisation's settings
 * to facility 1 in the same way.
 */
function migrateCloudDevicePerFacility(db: any) {
    console.log('Running Migration v54 (cloud pairing per facility)...');
    if (tableExists(db, 'facilities')) {
        addColumn(db, 'facilities', 'cloud_enabled INTEGER NOT NULL DEFAULT 0');
        addColumn(db, 'facilities', 'cloud_clinic_id TEXT');
        if (tableExists(db, 'settings')) {
            const settings = db.prepare('SELECT cloud_enabled, cloud_clinic_id FROM settings LIMIT 1').get() as any;
            if (settings) {
                db.prepare('UPDATE facilities SET cloud_enabled = ?, cloud_clinic_id = ? WHERE id = 1')
                    .run(settings.cloud_enabled ? 1 : 0, settings.cloud_clinic_id ?? null);
            }
        }
    }
    if (!tableExists(db, 'cloud_device')) return;
    const existing = new Set((db.prepare('PRAGMA table_info(cloud_device)').all() as any[]).map(c => c.name));
    const copied = CLOUD_DEVICE_COLUMNS.filter(column => existing.has(column));
    const facility = existing.has('facility_id') ? 'COALESCE(facility_id, 1)' : '1';
    // Copy out, recreate, copy back: no ALTER TABLE RENAME, which re-checks
    // every trigger in the schema and fails on old vaults with a stale one.
    db.exec(`CREATE TEMP TABLE cloud_device_v54 AS SELECT ${facility} AS facility_id, ${copied.join(', ')} FROM cloud_device`);
    db.exec('DROP TABLE cloud_device');
    db.exec(`
        CREATE TABLE cloud_device (
            facility_id INTEGER PRIMARY KEY,
            state TEXT NOT NULL CHECK (state IN ('requested', 'paired', 'revoked')),
            hfr_id TEXT NOT NULL,
            request_id TEXT,
            request_expires_at INTEGER,
            device_id TEXT,
            clinic_id TEXT,
            data_push_url TEXT,
            label TEXT NOT NULL,
            signing_public TEXT NOT NULL,
            signing_private_protected TEXT NOT NULL,
            signing_created_at INTEGER NOT NULL,
            previous_signing_public TEXT,
            previous_signing_private_protected TEXT,
            sealing_public TEXT NOT NULL,
            sealing_private_protected TEXT NOT NULL,
            paired_at INTEGER,
            revoked_reason TEXT,
            updated_at INTEGER NOT NULL,
            iot_private_protected TEXT,
            iot_public TEXT,
            iot_certificate_pem TEXT,
            iot_endpoint TEXT,
            iot_topic TEXT,
            iot_client_id TEXT
        )
    `);
    db.exec(`INSERT INTO cloud_device (facility_id, ${copied.join(', ')})
        SELECT facility_id, ${copied.join(', ')} FROM temp.cloud_device_v54`);
    db.exec('DROP TABLE temp.cloud_device_v54');
    // One live pairing per HFR ID across facilities; the relay keeps one
    // computer per HFR ID, so a second would revoke the first.
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_device_hfr ON cloud_device(hfr_id) WHERE state <> 'revoked'`);
}

/**
 * Essential outpatient conditions (issue #56 seed core).
 * ICD-10: handbook-mapped common codes. ICD-11 MMS: mapped 2026-10-04 via
 * the WHO ICD-API (release 2025-01, MMS linearization) -- script at
 * desktop/scripts/map_icd11.py. URIs ship with codes per CC BY-ND 3.0 IGO.
 * (c) WHO -- see suggested citation in desktop/scripts/map_icd11.py.
 * Curated, extensible: append rows, never edit shipped ones.
 */
const SEED_CONDITIONS: Array<[string, string, string, string]> = [
    ['Essential hypertension', 'I10', 'BA00.Z', 'https://id.who.int/icd/release/11/2025-01/mms/761947693/unspecified'],
    ['Type 2 diabetes mellitus', 'E11.9', '5A11', 'https://id.who.int/icd/release/11/2025-01/mms/119724091'],
    ['Type 1 diabetes mellitus', 'E10.9', '5A10', 'https://id.who.int/icd/release/11/2025-01/mms/1651053999'],
    ['Acute upper respiratory infection', 'J06.9', 'CA07.0', 'https://id.who.int/icd/release/11/2025-01/mms/819139656'],
    ['Acute pharyngitis', 'J02.9', 'CA02.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1791890273/unspecified'],
    ['Acute bronchitis', 'J20.9', 'CA42.Z', 'https://id.who.int/icd/release/11/2025-01/mms/727572936/unspecified'],
    ['Asthma', 'J45.909', 'CA23', 'https://id.who.int/icd/release/11/2025-01/mms/1656445230'],
    ['COPD', 'J44.9', 'CA22.Z', 'https://id.who.int/icd/release/11/2025-01/mms/133207228/unspecified'],
    ['Pneumonia', 'J18.9', 'CA40.Z', 'https://id.who.int/icd/release/11/2025-01/mms/142052508/unspecified'],
    ['Chronic sinusitis', 'J32.9', 'CA0A.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1836987572/unspecified'],
    ['Allergic rhinitis', 'J30.9', 'CA08.0Z', 'https://id.who.int/icd/release/11/2025-01/mms/1711769234/unspecified'],
    ['Chronic rhinitis', 'J31.0', 'CA09.0', 'https://id.who.int/icd/release/11/2025-01/mms/1346915097'],
    ['Gastritis', 'K29.70', 'DA42.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1871672644/unspecified'],
    ['Gastro-oesophageal reflux disease', 'K21.9', 'DA22.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1391387859/unspecified'],
    ['Dyspepsia', 'K30', 'MD92', 'https://id.who.int/icd/release/11/2025-01/mms/869622187'],
    ['Irritable bowel syndrome', 'K58.9', 'DD91.0Z', 'https://id.who.int/icd/release/11/2025-01/mms/1158238623/unspecified'],
    ['Constipation', 'K59.00', 'ME05.0', 'https://id.who.int/icd/release/11/2025-01/mms/502284069'],
    ['Infectious diarrhoea', 'A09', '1A40.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1688127370/unspecified'],
    ['Typhoid fever', 'A01.00', '1A07.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1528414070/unspecified'],
    ['Malaria', 'B54', '1F4Z', 'https://id.who.int/icd/release/11/2025-01/mms/1439886552/unspecified'],
    ['Dengue fever', 'A90', '1D2Z', 'https://id.who.int/icd/release/11/2025-01/mms/1959883044/unspecified'],
    ['Chickenpox', 'B01.9', '1E90.0', 'https://id.who.int/icd/release/11/2025-01/mms/1667539108'],
    ['Measles', 'B05.9', '1F03', 'https://id.who.int/icd/release/11/2025-01/mms/1826431497'],
    ['Mumps', 'B26.9', '1D80', 'https://id.who.int/icd/release/11/2025-01/mms/1208294714'],
    ['Anaemia', 'D64.9', '3A9Z', 'https://id.who.int/icd/release/11/2025-01/mms/224336967/unspecified'],
    ['Iron deficiency anaemia', 'D50.9', '3A00.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1577750667/unspecified'],
    ['Hypothyroidism', 'E03.9', '5A00.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1722092627/unspecified'],
    ['Hyperthyroidism', 'E05.90', '5A02.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1470387017/unspecified'],
    ['Obesity', 'E66.9', '5B81.Z', 'https://id.who.int/icd/release/11/2025-01/mms/149403041/unspecified'],
    ['Hyperlipidaemia', 'E78.5', '5C80.Z', 'https://id.who.int/icd/release/11/2025-01/mms/2023062398/unspecified'],
    ['Polycystic ovarian syndrome', 'E28.2', '5A80.1', 'https://id.who.int/icd/release/11/2025-01/mms/1213633323'],
    ['Migraine', 'G43.909', '8A80.Z', 'https://id.who.int/icd/release/11/2025-01/mms/669367341/unspecified'],
    ['Tension headache', 'G44.209', '8A81.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1410019257/unspecified'],
    ['Headache', 'R51', 'MB4D', 'https://id.who.int/icd/release/11/2025-01/mms/1405405864'],
    ['Fever', 'R50.9', 'MG26', 'https://id.who.int/icd/release/11/2025-01/mms/915343154'],
    ['Cough', 'R05', 'MD12', 'https://id.who.int/icd/release/11/2025-01/mms/2027526159'],
    ['Abdominal pain', 'R10.9', 'MD81.4', 'https://id.who.int/icd/release/11/2025-01/mms/166022696'],
    ['Dizziness', 'R42', 'MB48.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1890374210/unspecified'],
    ['Low back pain', 'M54.50', 'ME84.2Z', 'https://id.who.int/icd/release/11/2025-01/mms/1815305992/unspecified'],
    ['Osteoarthritis', 'M19.90', 'FA0Z', 'https://id.who.int/icd/release/11/2025-01/mms/558562409/unspecified'],
    ['Rheumatoid arthritis', 'M05.9', 'FA20.Z', 'https://id.who.int/icd/release/11/2025-01/mms/576319925/unspecified'],
    ['Urinary tract infection', 'N39.0', 'GC08.Z', 'https://id.who.int/icd/release/11/2025-01/mms/1848472780/unspecified'],
    ['Kidney stone', 'N20.0', 'GB70.0Z', 'https://id.who.int/icd/release/11/2025-01/mms/389168514/unspecified'],
    ['Dysmenorrhoea', 'N94.6', 'GA34.3', 'https://id.who.int/icd/release/11/2025-01/mms/1703914672'],
    ['Vaginitis', 'N76.0', 'GA02.Z', 'https://id.who.int/icd/release/11/2025-01/mms/290861382/unspecified'],
    ['Eczema', 'L30.9', 'EA8Z', 'https://id.who.int/icd/release/11/2025-01/mms/1887882424/unspecified'],
    ['Urticaria', 'L50.9', 'EB05', 'https://id.who.int/icd/release/11/2025-01/mms/993242399'],
    ['Itching of skin', 'L29.9', 'ME65.1', 'https://id.who.int/icd/release/11/2025-01/mms/86210128'],
    ['Scabies', 'B86', '1G04.Z', 'https://id.who.int/icd/release/11/2025-01/mms/876005123/unspecified'],
    ['Conjunctivitis', 'H10.9', '9A60.Z', 'https://id.who.int/icd/release/11/2025-01/mms/831696556/unspecified'],
    ['Otitis media', 'H66.90', 'AB0Z', 'https://id.who.int/icd/release/11/2025-01/mms/1079654421/unspecified'],
    ['Dental caries', 'K02.9', 'DA08.0', 'https://id.who.int/icd/release/11/2025-01/mms/1983306720'],
    ['Anxiety', 'F41.9', 'MB24.3', 'https://id.who.int/icd/release/11/2025-01/mms/2027043655'],
    ['Depression', 'F32.9', '6A7Z', 'https://id.who.int/icd/release/11/2025-01/mms/1563440232/unspecified'],
    ['Insomnia', 'G47.00', '7A0Z', 'https://id.who.int/icd/release/11/2025-01/mms/1038292737/unspecified'],
    ['Coronary artery disease', 'I25.10', 'BA8Z', 'https://id.who.int/icd/release/11/2025-01/mms/1059873720/unspecified'],
    ['Heart failure', 'I50.9', 'BD1Z', 'https://id.who.int/icd/release/11/2025-01/mms/1458683894/unspecified'],
];

/**
 * Essential medicines: brand row name, generic composition, common form
 * and strength (issue #56 seed core). Brands are widespread Indian
 * examples; the generic column is the normative one.
 */
const SEED_MEDICINES: Array<[string, string, string, string, string]> = [
    ['Crocin 500', 'Paracetamol', 'Crocin', 'Tab', '500mg'],
    ['Dolo 650', 'Paracetamol', 'Dolo', 'Tab', '650mg'],
    ['Brufen 400', 'Ibuprofen', 'Brufen', 'Tab', '400mg'],
    ['Voveran 50', 'Diclofenac', 'Voveran', 'Tab', '50mg'],
    ['Azithral 500', 'Azithromycin', 'Azithral', 'Tab', '500mg'],
    ['Moxikind 500', 'Amoxicillin', 'Moxikind', 'Cap', '500mg'],
    ['Augmentin 625', 'Amoxicillin + Clavulanate', 'Augmentin', 'Tab', '625mg'],
    ['Zifi 200', 'Cefixime', 'Zifi', 'Tab', '200mg'],
    ['Metrogyl 400', 'Metronidazole', 'Metrogyl', 'Tab', '400mg'],
    ['Cetzine 10', 'Cetirizine', 'Cetzine', 'Tab', '10mg'],
    ['Lorfast 10', 'Loratadine', 'Lorfast', 'Tab', '10mg'],
    ['Montair 10', 'Montelukast', 'Montair', 'Tab', '10mg'],
    ['Asthalin inhaler', 'Salbutamol', 'Asthalin', 'Inhaler', '100mcg'],
    ['Omez 20', 'Omeprazole', 'Omez', 'Cap', '20mg'],
    ['Pantocid 40', 'Pantoprazole', 'Pantocid', 'Tab', '40mg'],
    ['Domstal 10', 'Domperidone', 'Domstal', 'Tab', '10mg'],
    ['Emeset 4', 'Ondansetron', 'Emeset', 'Tab', '4mg'],
    ['Electral powder', 'Oral rehydration salts', 'Electral', 'Powder', '21.8g'],
    ['Glycomet 500', 'Metformin', 'Glycomet', 'Tab', '500mg'],
    ['Amaryl 1', 'Glimepiride', 'Amaryl', 'Tab', '1mg'],
    ['Atorva 10', 'Atorvastatin', 'Atorva', 'Tab', '10mg'],
    ['Amlopress 5', 'Amlodipine', 'Amlopress', 'Tab', '5mg'],
    ['Losar 50', 'Losartan', 'Losar', 'Tab', '50mg'],
    ['Metolar 50', 'Metoprolol', 'Metolar', 'Tab', '50mg'],
    ['Ecosprin 75', 'Aspirin', 'Ecosprin', 'Tab', '75mg'],
    ['Clopilet 75', 'Clopidogrel', 'Clopilet', 'Tab', '75mg'],
    ['Thyrox 50', 'Levothyroxine', 'Thyrox', 'Tab', '50mcg'],
    ['Wysolone 5', 'Prednisolone', 'Wysolone', 'Tab', '5mg'],
    ['Decadron 0.5', 'Dexamethasone', 'Decadron', 'Tab', '0.5mg'],
    ['Flucos 150', 'Fluconazole', 'Flucos', 'Cap', '150mg'],
    ['Permite 5%', 'Permethrin', 'Permite', 'Cream', '5%'],
    ['Betadine ointment', 'Povidone-iodine', 'Betadine', 'Oint', '10%'],
    ['Calamine lotion', 'Calamine + Zinc oxide', 'Calamine', 'Lotion', '8%+8%'],
    ['Becosules', 'B-complex + Vitamin C', 'Becosules', 'Cap', '1 cap'],
    ['Shelcal', 'Calcium + Vitamin D3', 'Shelcal', 'Tab', '500mg+250IU'],
    ['Uprise-D3', 'Cholecalciferol', 'Uprise-D3', 'Cap', '60k IU'],
    ['Autrin', 'Ferrous sulfate + Folic acid', 'Autrin', 'Cap', '150mg+0.5mg'],
    ['Mecobalamin 500', 'Methylcobalamin', 'Nurokind', 'Tab', '500mcg']
];

/**
 * Practice Standards Profile (issue #51): clinic-wide presentation lens.
 * Stored records stay canonical; this only selects display defaults,
 * input presets, and export targets. India ABDM is the default.
 */
const PRACTICE_PROFILE_DEFAULT = 'india_abdm';
