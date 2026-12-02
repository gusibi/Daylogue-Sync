import { execSync } from 'node:child_process';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

function formatDateUtc8(ms: number): string {
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function resolveServerVersion(): string {
  if (process.env.SERVER_VERSION?.trim()) {
    return process.env.SERVER_VERSION.trim();
  }
  try {
    const headEpochSec = Number(execSync('git log -1 --format=%ct', { encoding: 'utf8' }).trim());
    const date = formatDateUtc8(Number.isFinite(headEpochSec) ? headEpochSec * 1000 : Date.now());
    const countRaw = execSync(
      `git rev-list --count --since="${date}T00:00:00+08:00" --until="${date}T23:59:59+08:00" HEAD`,
      { encoding: 'utf8' }
    ).trim();
    const seq = Math.max(1, Number.parseInt(countRaw, 10) || 1);
    return `${date}.${String(seq).padStart(2, '0')}`;
  } catch {
    return `${formatDateUtc8(Date.now())}.01`;
  }
}

export default defineConfig({
  plugins: [sveltekit()],
  define: {
    __SERVER_VERSION__: JSON.stringify(resolveServerVersion())
  }
});
