import { useEffect, useState } from "react";

/** A setting kept in this browser's localStorage. */
export function usePref<T extends string>(key: string, initial: T, allowed: readonly T[]): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const saved = localStorage.getItem(`coverage-lab.${key}`) as T | null;
    return saved && allowed.includes(saved) ? saved : initial;
  });
  useEffect(() => {
    localStorage.setItem(`coverage-lab.${key}`, value);
  }, [key, value]);
  return [value, setValue];
}

/** A positive number kept in this browser's localStorage. */
export function useNumberPref(key: string, initial: number): [number, (v: number) => void] {
  const [value, setValue] = useState(() => {
    const n = Number(localStorage.getItem(`coverage-lab.${key}`));
    return Number.isFinite(n) && n > 0 ? n : initial;
  });
  useEffect(() => {
    localStorage.setItem(`coverage-lab.${key}`, String(value));
  }, [key, value]);
  return [value, setValue];
}
