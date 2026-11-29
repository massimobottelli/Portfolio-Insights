/**
 * Hook per l'aggiornamento automatico dei prezzi di chiusura (batch) all'apertura
 * della pagina Performance.
 *
 * Flusso:
 * 1. Al mount chiama GET /api/prices/status (lettura pura DB, zero EODHD quota)
 * 2. Se ci sono quotazioni stantie (isCurrent === false) e non già tentato oggi
 *    → POST /api/prices/update (batch)
 * 3. Espone { refreshing, error, done } per l'UI (non bloccante)
 *
 * Guardia anti-ripetizione:
 * - flag in sessionStorage (chiave `pricesRefresh:YYYY-MM-DD`)
 * - dedupe della promise in-flight a livello di modulo
 * - evita chiamate ripetute nello stesso giorno (es. weekend: ultima quotazione
 *   venerdì, la app segnala "stantia" fino a lunedì)
 */
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from './api';
import type { PricesStatusResponse } from '../types';

/** Guardia in-flight di modulo: evita batch concorrenti. */
let inflightPromise: Promise<boolean> | null = null;

function getSessionKey(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `pricesRefresh:${d.getFullYear()}-${mm}-${dd}`;
}

function alreadyAttemptedToday(): boolean {
  return sessionStorage.getItem(getSessionKey()) === 'done';
}

function markAttemptedToday(): void {
  sessionStorage.setItem(getSessionKey(), 'done');
}

/**
 * Tenta l'aggiornamento batch dei prezzi di chiusura, con guardia.
 * @returns true se l'aggiornamento è stato eseguito (anche con zero dati nuovi)
 */
async function triggerBatchUpdate(): Promise<boolean> {
  // Evita chiamate ripetute nello stesso giorno
  if (alreadyAttemptedToday()) return false;

  // Dedupe in-flight
  if (inflightPromise) return inflightPromise;

  inflightPromise = (async () => {
    try {
      const res = await apiFetch('/api/prices/update', { method: 'POST' });
      if (res.status === 503) {
        console.warn('[pricesRefresh] EODHD_API_KEY non configurata, batch saltato');
        return false;
      }
      if (res.status === 429) {
        console.warn('[pricesRefresh] Rate limit batch, riprova tra un minuto');
        return false;
      }
      if (!res.ok) {
        console.warn('[pricesRefresh] Batch fallito:', res.status);
        return false;
      }
      return true;
    } catch (err) {
      console.warn('[pricesRefresh] Errore di rete batch:', err);
      return false;
    } finally {
      inflightPromise = null;
    }
  })();

  const result = await inflightPromise;
  markAttemptedToday();
  return result;
}

/**
 * Hook per l'aggiornamento automatico dei prezzi di chiusura batch.
 * Usare al mount della pagina Performance.
 *
 * @returns {{ refreshing: boolean, done: boolean, error: string | null }}
 */
export function usePricesAutoRefresh(): {
  refreshing: boolean;
  done: boolean;
  error: string | null;
} {
  const [refreshing, setRefreshing] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(false);

  useEffect(() => {
    // Evita attivazione in React Strict Mode (doppio mount in dev)
    if (mountedRef.current) return;
    mountedRef.current = true;

    let cancelled = false;

    const checkAndRefresh = async () => {
      // Se già tentato oggi, non fare nulla
      if (alreadyAttemptedToday()) {
        setDone(true);
        return;
      }

      try {
        const statusRes = await apiFetch('/api/prices/status');
        if (!statusRes.ok) {
          // Endpoint /status non presente (es. versione server vecchia)
          setDone(true);
          return;
        }
        const status: PricesStatusResponse = await statusRes.json();
        if (status.isCurrent) {
          setDone(true);
          return;
        }

        // Non bloccante: avvia il batch in background
        setRefreshing(true);
        await triggerBatchUpdate();
        if (!cancelled) {
          setDone(true);
        }
      } catch (err) {
        console.warn('[pricesRefresh] Errore durante status check:', err);
        if (!cancelled) {
          setError(
            'Impossibile aggiornare le quotazioni: riprova più tardi.'
          );
          setDone(true);
        }
      } finally {
        if (!cancelled) {
          setRefreshing(false);
        }
      }
    };

    checkAndRefresh();

    return () => {
      cancelled = true;
    };
  }, []);

  return { refreshing, done, error };
}