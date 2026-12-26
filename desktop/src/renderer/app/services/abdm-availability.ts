import type { DataService } from './api.service';

/** Whether this build has ABDM (shared/features.ts). Screens show none of it until this says so. */
export async function abdmAvailable(data: DataService): Promise<boolean> {
  try {
    return (await data.invoke<any>('abdmGetConfig'))?.available !== false;
  } catch {
    return false;
  }
}
