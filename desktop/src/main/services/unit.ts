/**
 * A step of database work. A server runs it once. A sealed clinic's connector
 * can run it again on newer records before the save counts, so the work only
 * reads and writes the database and returns a value: it sends nothing, changes
 * nothing held in memory and tells nobody. What needs the network goes after
 * the unit, and a second database step is a second unit.
 */
export type Unit = <T>(work: () => T) => Promise<T>;

export const serverUnit: Unit = async (work) => work();
