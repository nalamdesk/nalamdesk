/** Node's `Buffer` for the worker, which the ABDM and cloud code uses throughout. */
import { Buffer } from 'buffer/';

// The browser package reads base64url but cannot write it.
const plain = Buffer.prototype.toString;
Buffer.prototype.toString = function (encoding?: any, start?: number, end?: number) {
    return encoding === 'base64url'
        ? plain.call(this, 'base64', start, end).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        : plain.call(this, encoding, start, end);
};

export { Buffer };
