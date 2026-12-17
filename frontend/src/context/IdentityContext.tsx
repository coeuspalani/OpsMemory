'use client';

import { createContext, useCallback, useContext, useEffect, useState } from 'react';

export interface UserIdentity {
  tenantId: string;
  userId: string;
  displayName: string;
  role: string;
}

interface IdentityContextValue {
  identity: UserIdentity;
  updateIdentity: (patch: Partial<UserIdentity>) => void;
  resetIdentity: () => void;
}

const DEFAULT_IDENTITY: UserIdentity = {
  tenantId: 'default',
  userId: 'sre-oncall',
  displayName: 'On-Call SRE',
  role: 'Site Reliability Engineer',
};

const STORAGE_KEY = 'opsmemory_identity';
const IdentityContext = createContext<IdentityContextValue | undefined>(undefined);

export function IdentityProvider({ children }: { children: React.ReactNode }) {
  const [identity, setIdentity] = useState<UserIdentity>(DEFAULT_IDENTITY);

  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<UserIdentity>;
        setIdentity({
          tenantId: parsed.tenantId?.trim() || DEFAULT_IDENTITY.tenantId,
          userId: parsed.userId?.trim() || DEFAULT_IDENTITY.userId,
          displayName: parsed.displayName?.trim() || DEFAULT_IDENTITY.displayName,
          role: parsed.role?.trim() || DEFAULT_IDENTITY.role,
        });
      }
    } catch {
      setIdentity(DEFAULT_IDENTITY);
    }
  }, []);

  const updateIdentity = useCallback((patch: Partial<UserIdentity>) => {
    setIdentity((prev) => {
      const next: UserIdentity = {
        tenantId: (patch.tenantId ?? prev.tenantId).trim() || DEFAULT_IDENTITY.tenantId,
        userId: (patch.userId ?? prev.userId).trim() || DEFAULT_IDENTITY.userId,
        displayName:
          (patch.displayName ?? prev.displayName).trim() || DEFAULT_IDENTITY.displayName,
        role: (patch.role ?? prev.role).trim() || DEFAULT_IDENTITY.role,
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const resetIdentity = useCallback(() => {
    setIdentity(DEFAULT_IDENTITY);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(DEFAULT_IDENTITY));
  }, []);

  return (
    <IdentityContext.Provider value={{ identity, updateIdentity, resetIdentity }}>
      {children}
    </IdentityContext.Provider>
  );
}

export function useIdentity(): IdentityContextValue {
  const ctx = useContext(IdentityContext);
  if (!ctx) {
    throw new Error('useIdentity must be used inside IdentityProvider');
  }
  return ctx;
}
