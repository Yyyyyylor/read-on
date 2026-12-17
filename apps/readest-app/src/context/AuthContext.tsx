'use client';
import { createContext, useContext, type ReactNode } from 'react';
import type { User } from '@supabase/supabase-js';

interface AuthContextType {
  token: string | null;
  user: User | null;
  login: (token: string, user: User) => void;
  logout: () => void;
  refresh: () => Promise<boolean>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const offline: AuthContextType = {
  token: null,
  user: null,
  login: () => {},
  logout: () => {},
  refresh: async () => false,
};

export const AuthProvider = ({ children }: { children: ReactNode }) => (
  <AuthContext.Provider value={offline}>{children}</AuthContext.Provider>
);

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider');
  return context;
};
