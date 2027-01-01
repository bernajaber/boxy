const BOTS_OPEN_KEY = 'rokura.sidebar.botsOpen';

export function loadBotsOpen(): boolean {
  try {
    return localStorage.getItem(BOTS_OPEN_KEY) !== '0';
  } catch {
    return true;
  }
}

export function saveBotsOpen(open: boolean): void {
  try {
    localStorage.setItem(BOTS_OPEN_KEY, open ? '1' : '0');
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}
