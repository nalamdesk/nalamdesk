/** One patient's earlier visits, each with a short line where the model's can be trusted. */

import type { AiInstall } from './AiAddon';
import {
    MAX_VISITS, acceptSummary, buildMessages, needsModel, recordLine,
    type SummaryMessage, type SummaryVisit, type VisitLine
} from './visitSummary';

export interface PatientSummary {
    visits: VisitLine[];
    /** Finished visits in the record, of which the most recent are shown. */
    totalVisits: number;
}

export type Complete = (install: AiInstall, messages: SummaryMessage[]) => Promise<string>;

export async function summariseVisits(
    visits: SummaryVisit[], install: AiInstall, complete: Complete
): Promise<PatientSummary> {
    const lines = visits.slice(0, MAX_VISITS).map(recordLine);
    // One visit per question, so the model cannot carry a fact between them.
    for (const line of lines) {
        if (!needsModel(line.notes)) continue;
        line.summary = acceptSummary(line.notes, await complete(install, buildMessages(line.notes)));
    }
    return { visits: lines, totalVisits: visits.length };
}
