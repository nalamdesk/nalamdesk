import { isBlankRxLine, rxLinesKey } from '../../../../shared/prescription-order';

/**
 * What the doctor can type in a consultation, as one comparable string. Blank
 * prescription rows and the worked-out quantity are not the doctor's input.
 */
export function draftSnapshot(chart: any): string {
  const text = (value: unknown) => String(value ?? '');
  const lines = (Array.isArray(chart?.prescription) ? chart.prescription : []).filter((line: any) => !isBlankRxLine(line));
  return JSON.stringify([
    text(chart?.symptoms),
    text(chart?.examination_notes),
    text(chart?.diagnosis),
    text(chart?.diagnosis_type),
    Number(chart?.amount_paid) || 0,
    text(chart?.follow_up_date),
    (Array.isArray(chart?.investigations) ? chart.investigations : []).map((test: any) => text(test?.code)),
    rxLinesKey(lines),
    lines.map((line: any) => [line.quantity_derived ? '' : text(line.quantity), Number(line.refills) || 0])
  ]);
}
