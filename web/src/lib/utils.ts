import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function formatCompactNumber(n: number | undefined | null): string {
  const val = Number(n || 0)
  if (!Number.isFinite(val)) return '0'
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(val >= 10_000_000 ? 1 : 2)}M`
  if (val >= 1_000) return `${(val / 1_000).toFixed(val >= 100_000 ? 0 : 1)}K`
  return String(Math.round(val))
}
