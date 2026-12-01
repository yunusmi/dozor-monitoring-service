// A native path as it must be written inside a bash command. Unquoted backslashes are escapes in bash
// (`rm -rf C:\a` removes `C:a`), so a Windows path has to use forward slashes there. No-op on POSIX.
export const bashPath = (p) => (process.platform === 'win32' ? String(p).replace(/\\/g, '/') : p);
