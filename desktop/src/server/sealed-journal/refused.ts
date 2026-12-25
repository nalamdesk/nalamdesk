/** A request the journal will not carry out, and the status it answers with. */
export class Refused extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
    }
}
