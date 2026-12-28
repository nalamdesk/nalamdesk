/**
 * Node's own connections (`dns`, `https`, `net` and `mqtt`), which a browser
 * does not have. The relay posts records on for it and checks where they go,
 * so nothing here runs; if something did, no address would count as public.
 */
const absent = () => { throw new Error('A browser cannot connect that way'); };

export const promises = { lookup: absent };
export const lookup = absent;
export const request = absent;
export const connect = absent;

export class BlockList {
    addSubnet(): void { /* every address is refused below */ }
    check(): boolean { return true; }
}
export const isIPv4 = () => false;
export const isIPv6 = () => false;
