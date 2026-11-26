import { Injectable, effect, signal } from '@angular/core';

export type AppTheme = 'dark' | 'light';

@Injectable({
  providedIn: 'root',
})
export class ThemeService {
  readonly theme = signal<AppTheme>('light');

  constructor() {
    // Read stored preference, defaulting to 'light'
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = localStorage.getItem('logslicer_theme') as AppTheme | null;
      if (stored === 'light' || stored === 'dark') {
        this.theme.set(stored);
      }
    }

    // Effect to apply data-theme attribute and .dark class synchronously
    effect(() => {
      const t = this.theme();
      if (typeof document !== 'undefined') {
        const root = document.documentElement;
        root.setAttribute('data-theme', t);
        if (t === 'dark') {
          root.classList.add('dark');
        } else {
          root.classList.remove('dark');
        }
        try {
          localStorage.setItem('logslicer_theme', t);
        } catch {
          // ignore localStorage errors in sandboxed contexts
        }
      }
    });
  }

  toggleTheme(): void {
    this.theme.update((curr) => (curr === 'dark' ? 'light' : 'dark'));
  }

  setTheme(newTheme: AppTheme): void {
    this.theme.set(newTheme);
  }
}
