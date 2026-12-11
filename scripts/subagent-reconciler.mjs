import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createSubagentStore, defaultSubagentRoot } from './subagent-store.mjs';
import { createSubagentEngine } from './subagent-engine.mjs';
import { GLOBAL_SUBAGENT_SIGNALS_ROOT } from './subagent-watch.mjs';

function parseCli(argv) {
  const opts = {
    rootDir: defaultSubagentRoot(),
    signalsDir: GLOBAL_SUBAGENT_SIGNALS_ROOT,
    pollMs: 3000,
    idleGraceMs: 20000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) opts.rootDir = path.resolve(argv[++i]);
    else if (a === '--signals-dir' && argv[i + 1]) opts.signalsDir = path.resolve(argv[++i]);
    else if (a === '--poll-ms' && argv[i + 1]) opts.pollMs = Number(argv[++i]);
    else if (a === '--idle-grace-ms' && argv[i + 1]) opts.idleGraceMs = Number(argv[++i]);
  }
  return opts;
}

/**
 * Run the on-demand single-instance fenced reconciler loop until in-flight attempts drain + grace expires,
 * or until the lease is lost to a newer host.
 */
export async function runOnDemandReconciler({
  rootDir = defaultSubagentRoot(),
  signalsDir = GLOBAL_SUBAGENT_SIGNALS_ROOT,
  pollMs = 3000,
  idleGraceMs = 20000,
  adapter,
  now = () => Date.now(),
} = {}) {
  const store = createSubagentStore({ rootDir, now });
  const holderId = randomUUID();
  const lease = store.acquireLease({ holderId, pid: process.pid, ttlMs: Math.max(15000, pollMs * 5) });
  if (!lease.acquired) {
    store.close();
    return { exited: 'lease-held-by-other', holderId: lease.holderId, holderPid: lease.holderPid };
  }

  const leaseCtx = { holderId, leaseEpoch: lease.leaseEpoch };
  const engine = createSubagentEngine({
    rootDir,
    signalsDir,
    store,
    adapter,
    now,
    autoSpawnReconciler: false,
  });

  let watcher = null;
  let wakeupRequested = false;
  let stopped = false;

  try {
    if (fs.existsSync(store.eventsDir)) {
      watcher = fs.watch(store.eventsDir, { recursive: true }, () => {
        wakeupRequested = true;
      });
      watcher.on('error', () => {});
    }
  } catch {
    // Fallback purely to interval polling if fs.watch fails.
  }

  let emptySince = null;
  let exitReason = 'idle-drained';

  engine.writeHeartbeat(leaseCtx);

  try {
    while (!stopped) {
      const renewed = store.renewLease({
        holderId,
        leaseEpoch: leaseCtx.leaseEpoch,
        ttlMs: Math.max(15000, pollMs * 5),
      });
      if (!renewed) {
        exitReason = 'lease-lost';
        break;
      }

      try {
        await engine.reconcileAllInFlight({ leaseCtx });
      } catch (err) {
        if (err?.code === 'reconciler-lease-lost') {
          exitReason = 'lease-lost';
          break;
        }
      }

      const remaining = store.listInFlightAttempts().length;
      if (remaining === 0) {
        emptySince ??= now();
        if (now() - emptySince >= idleGraceMs) {
          exitReason = 'idle-drained';
          break;
        }
      } else {
        emptySince = null;
      }

      const sliceMs = 200;
      const waitEnd = Date.now() + pollMs;
      while (!stopped && !wakeupRequested && Date.now() < waitEnd) {
        await delay(Math.min(sliceMs, Math.max(20, waitEnd - Date.now())));
      }
      wakeupRequested = false;
    }
  } finally {
    try {
      watcher?.close();
    } catch {}
    store.releaseLease(leaseCtx);
    engine.close();
  }

  return { exited: exitReason, holderId, leaseEpoch: leaseCtx.leaseEpoch };
}

export function runCli() {
  const opts = parseCli(process.argv.slice(2));
  runOnDemandReconciler(opts)
    .then((res) => {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`[subagent-reconciler] fatal: ${err?.message ?? err}\n`);
      process.exitCode = 1;
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
