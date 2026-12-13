import pkg from '../../package.json';

/** Single source of truth: apps/cli/package.json "version". Bundled inline by tsup. */
export const CODETHON_VERSION: string = pkg.version;
