import type { Router } from '@angular/router';
import type { DataService } from '../services/api.service';
import type { AuthService } from '../services/auth.service';
import { newRequestId } from '../services/request-id';
import type { DialogService } from '../shared/services/dialog.service';
import { DoctorPickService, SOLE_PRACTITIONER_REASON } from '../shared/services/doctor-pick.service';

/**
 * The main queue button by role. A nurse takes vitals and a receptionist
 * cannot consult. Custom roles keep the consultation button: the screen is
 * not told their permissions, and the server still checks.
 */
export function queuePrimaryAction(role: string | undefined): 'consult' | 'vitals' | null {
  if (role === 'nurse') return 'vitals';
  return role === 'receptionist' ? null : 'consult';
}

export interface StartConsultDeps {
  data: DataService;
  router: Router;
  dialog: DialogService;
  auth?: AuthService;
  doctorPick?: DoctorPickService;
  tr: (text: string) => string;
  /** One id per queue entry until the start succeeds, so a retry cannot begin a second encounter. */
  startRequestIds: Map<number, string>;
  refresh: () => Promise<unknown>;
}

/** Starts or resumes the consultation for a queue entry and opens it. */
export async function startConsultation(item: any, deps: StartConsultDeps): Promise<void> {
  try {
    let encounter: any;
    if (item.active_encounter_id) {
      encounter = await deps.data.invoke<any>('resumeConsultation', { encounterId: item.active_encounter_id });
    } else {
      const startRequestId = deps.startRequestIds.get(item.id) || newRequestId();
      deps.startRequestIds.set(item.id, startRequestId);
      let doctorId: number | undefined;
      let attributionReason: string | undefined;
      const currentUser = deps.auth?.getUser();
      if (currentUser?.role === 'admin') {
        const doctors = await deps.data.invoke<any[]>('getDoctors').catch(() => []);
        if (!doctors || doctors.length === 0) {
          await deps.dialog.open({
            title: 'No responsible doctor',
            message: 'No active doctor on file. An admin consultation needs a licensed practitioner attached.',
            type: 'warning'
          });
          return;
        }
        // One doctor -> deterministic; several -> the admin explicitly picks the attending.
        const picked = deps.doctorPick ? await deps.doctorPick.request(doctors) : (doctors[0]?.id != null ? { id: doctors[0].id, reason: SOLE_PRACTITIONER_REASON } : null);
        if (picked == null) return;
        doctorId = picked.id;
        attributionReason = picked.reason;
      }
      encounter = await deps.data.invoke<any>('beginConsultation', {
        patientId: item.patient_id,
        queueEntryId: item.id,
        startRequestId,
        ...(doctorId ? { doctorId } : {}),
        ...(attributionReason ? { attributionReason } : {})
      });
      deps.startRequestIds.delete(item.id);
    }
    await deps.refresh();
    deps.router.navigate(['/visit', item.patient_id], {
      state: { isConsulting: true, encounterId: encounter.id, patientName: item.patient_name }
    });
  } catch (e) {
    console.error('Could not start consultation', e);
    const raw = e instanceof Error ? e.message : '';
    // Another practitioner's in-progress encounter: denial by design
    // (clinical responsibility), so explain instead of dumping IPC framing.
    const taken = /responsible practitioner/i.test(raw);
    const refused = /forbidden|unauthorized/i.test(raw);
    const cause = raw ? String(raw.split('Error: ').pop()).trim() : '';
    // Refused on a consultation nobody has begun: it is the role, not a colleague.
    if (refused && !taken && !item.active_encounter_id) {
      await deps.dialog.open({
        title: deps.tr('Cannot start consultation'),
        message: deps.tr('Only a doctor or an admin can start a consultation.'),
        type: 'warning'
      });
      return;
    }
    const denied = taken || refused;
    await deps.dialog.open({
      title: denied ? 'Consultation in progress' : 'Error',
      message: denied
        ? 'This consultation was started by another practitioner. Only they, or the staff member who started it, can resume it.'
        : cause ? `Failed to start consultation: ${cause}` : 'Failed to start consultation',
      type: denied ? 'warning' : 'error'
    });
  }
}
