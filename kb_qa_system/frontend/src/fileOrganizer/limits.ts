export const MAX_BATCH_FILES = 500;
export const MAX_BATCH_BYTES = 256 * 1024 * 1024;
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_PREVIEW_ENTRIES = 50_000;
// A stopped rename can leave one batch of stage files and final copies.
export const MAX_RECOVERY_ENTRIES = MAX_PREVIEW_ENTRIES + 2 * MAX_BATCH_FILES;
