export interface WslDistroOption {
  name: string;
  default: boolean;
  rootPath: string;
}

/** Sorts WSL 2 distros with the default distro first while preserving relative order otherwise. */
export function sortWslDistros(
  distros: readonly WslDistroOption[],
): WslDistroOption[] {
  return [...distros].sort((a, b) => Number(b.default) - Number(a.default));
}

/** How the New Workspace empty state presents WSL 2 entry points for a given OS/distro list. */
export function wslPickerMode(
  distros: readonly WslDistroOption[],
): 'none' | 'single' | 'menu' {
  if (distros.length === 0) return 'none';
  if (distros.length === 1) return 'single';

  return 'menu';
}
