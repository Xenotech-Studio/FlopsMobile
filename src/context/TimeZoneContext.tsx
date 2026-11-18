import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { getUserTimeZonePreference, saveUserTimeZonePreference } from '../api';
import { useSession } from './SessionContext';
import {
  configureCoreTimeZoneGetter,
  DEFAULT_USER_TIME_ZONE,
  normalizeUserTimeZone,
  requireUserTimeZone,
} from '../utils/userTime';

type TimeZoneContextValue = {
  timeZone: string;
  isLoading: boolean;
  saveTimeZone: (value: string) => Promise<string>;
};

type LoadedZone = { identity: string; timeZone: string };

const TimeZoneContext = createContext<TimeZoneContextValue | null>(null);

export function TimeZoneProvider({ children }: { children: React.ReactNode }) {
  const { session } = useSession();
  const identity = session ? `${session.server_base_url}\0${session.user_id}` : '';
  const [loaded, setLoaded] = useState<LoadedZone | null>(null);
  const [loadingIdentity, setLoadingIdentity] = useState('');
  const timeZone = loaded?.identity === identity ? loaded.timeZone : DEFAULT_USER_TIME_ZONE;
  const timeZoneRef = useRef(timeZone);
  timeZoneRef.current = timeZone;

  // flowtask-core utilities run outside React. The getter resolves the current
  // authenticated identity on every call; no OS/process TZ is consulted.
  configureCoreTimeZoneGetter(() => timeZoneRef.current);

  useEffect(() => {
    if (!session || !identity) {
      setLoaded(null);
      setLoadingIdentity('');
      return;
    }
    let cancelled = false;
    setLoadingIdentity(identity);
    void getUserTimeZonePreference(session)
      .then((value) => {
        if (!cancelled) setLoaded({ identity, timeZone: normalizeUserTimeZone(value) });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ identity, timeZone: DEFAULT_USER_TIME_ZONE });
      })
      .finally(() => {
        if (!cancelled) setLoadingIdentity('');
      });
    return () => {
      cancelled = true;
    };
  }, [identity, session]);

  const saveTimeZone = useCallback(async (value: string) => {
    if (!session || !identity) throw new Error('登录状态不可用，无法保存时区。');
    const requested = requireUserTimeZone(value);
    const saved = normalizeUserTimeZone(await saveUserTimeZonePreference(session, requested));
    setLoaded({ identity, timeZone: saved });
    return saved;
  }, [identity, session]);

  return (
    <TimeZoneContext.Provider
      value={{ timeZone, isLoading: loadingIdentity === identity && loaded?.identity !== identity, saveTimeZone }}
    >
      {children}
    </TimeZoneContext.Provider>
  );
}
export function useTimeZone(): TimeZoneContextValue {
  const value = useContext(TimeZoneContext);
  if (!value) throw new Error('useTimeZone must be used within TimeZoneProvider');
  return value;
}
