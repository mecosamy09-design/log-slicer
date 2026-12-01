import { Injectable } from '@angular/core';
import {
  AnalysisReport,
  NoiseFilterConfig,
  UploadedLogFile,
} from '../models/log-entry.model';

export interface PersistedSession {
  report: AnalysisReport;
  uploadedFiles: UploadedLogFile[];
  selectedTraceId: string | null;
  crossFileTraceId: string | null;
  activeView: 'explorer' | 'crossfile' | 'issues' | 'scoped' | 'settings';
  noiseConfig?: NoiseFilterConfig;
  savedAt: number;
}

const DB_NAME = 'logslicer_db';
const DB_VERSION = 1;
const STORE_NAME = 'session_store';
const SESSION_KEY = 'active_session';

@Injectable({
  providedIn: 'root',
})
export class LogPersistenceService {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private getDB(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    if (typeof window === 'undefined' || !window.indexedDB) {
      return Promise.reject(new Error('IndexedDB is not available in this environment'));
    }

    this.dbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);

        req.onupgradeneeded = (event) => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };

        req.onsuccess = () => {
          resolve(req.result);
        };

        req.onerror = () => {
          reject(req.error || new Error('Failed to open IndexedDB'));
        };

        req.onblocked = () => {
          console.warn('[LogPersistence] IndexedDB open blocked');
        };
      } catch (err) {
        reject(err);
      }
    });

    return this.dbPromise;
  }

  async saveSession(session: PersistedSession): Promise<void> {
    try {
      const db = await this.getDB();
      return new Promise<void>((resolve, reject) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const req = store.put(session, SESSION_KEY);

          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        } catch (err) {
          reject(err);
        }
      });
    } catch (err) {
      console.warn('[LogPersistence] Could not save session to IndexedDB:', err);
    }
  }

  async loadSession(): Promise<PersistedSession | null> {
    try {
      const db = await this.getDB();
      return new Promise<PersistedSession | null>((resolve, reject) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const req = store.get(SESSION_KEY);

          req.onsuccess = () => {
            const result = req.result as PersistedSession | undefined;
            resolve(result || null);
          };

          req.onerror = () => reject(req.error);
        } catch (err) {
          reject(err);
        }
      });
    } catch (err) {
      console.warn('[LogPersistence] Could not load session from IndexedDB:', err);
      return null;
    }
  }

  async clearSession(): Promise<void> {
    try {
      const db = await this.getDB();
      return new Promise<void>((resolve, reject) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const req = store.delete(SESSION_KEY);

          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        } catch (err) {
          reject(err);
        }
      });
    } catch (err) {
      console.warn('[LogPersistence] Could not clear session in IndexedDB:', err);
    }
  }
}
