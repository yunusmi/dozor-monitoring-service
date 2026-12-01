import { applyTheme, type Theme } from '@dozor/ui/tokens';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

/** Same key and same rule as the inline snippet of index.html, which sets the attribute before the first paint (no flash). */
export const THEME_STORAGE_KEY = 'dozor.theme';

function currentTheme(): Theme {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

interface ThemeValue {
  readonly theme: Theme;
  readonly setTheme: (theme: Theme) => void;
  readonly toggle: () => void;
}

const ThemeContext = createContext<ThemeValue | null>(null);

export function useTheme(): ThemeValue {
  const value = useContext(ThemeContext);
  if (value === null) throw new Error('useTheme needs <ThemeProvider>');
  return value;
}

/**
 * Dark is the default (the product's accent-on-dark language); the stored choice wins. The state is read from <html data-theme>,
 * which the inline snippet already set, so React and the first paint agree. No tokens or user data are stored, only "dark"/"light".
 */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(currentTheme);

  const setTheme = useCallback((next: Theme) => {
    applyTheme(next);
    setThemeState(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // storage is blocked: the choice lasts until reload
    }
  }, []);

  const value = useMemo<ThemeValue>(
    () => ({ theme, setTheme, toggle: () => { setTheme(theme === 'dark' ? 'light' : 'dark'); } }),
    [theme, setTheme],
  );
  return <ThemeContext value={value}>{children}</ThemeContext>;
}
