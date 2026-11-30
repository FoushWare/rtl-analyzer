import { constants } from 'node:fs';

/**
 * True where protected file access exists. Apply and Rollback refuse without it (Windows has no O_NOFOLLOW): the refusal is covered by
 * controlled-apply.test.ts and, on Windows, by windows-secure-access-contract.test.ts. Tests that need a successful Apply skip there.
 */
export const SECURE_FILE_ACCESS = constants.O_NOFOLLOW !== undefined;
