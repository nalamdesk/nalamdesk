/**
 * The role engine for the worker: the browser build of the same Cedar release
 * the server runs, which must be loaded before the first check.
 */
import init from '@cedar-policy/cedar-wasm/web';

export { preparsePolicySet, statefulIsAuthorized } from '@cedar-policy/cedar-wasm/web';

let loading: Promise<unknown> | null = null;

export const cedarReady = (url: string) => loading ??= init({ module_or_path: url });
