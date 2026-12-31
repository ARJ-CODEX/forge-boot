'use strict';
/* Back law (A.R.J, 2026-12-17) for Linux/desktop apps.
   Closing the window from the root screen always asks Stay / Exit first.
   The wording is stronger when the renderer reports unsaved changes or a
   running operation, or when the main process knows work is running.
   After a confirmed Exit, cleanup runs and is awaited (bounded) so no
   zombie or orphaned child processes are left behind.
   Smoke/simulation runs bypass the prompt so automated tests can quit. */

function isSmokeRun(env = process.env, argv = process.argv) {
  if (argv.includes('--smoke') || argv.includes('--selftest')) return true;
  return Object.keys(env).some(k =>
    /(SMOKE|SIMULATE|SELFTEST)/.test(k) && env[k] && env[k] !== '0');
}

function exitDialogOptions({ appName, dirty = false, running = false, detail = '' }) {
  const name = String(appName || 'This app');
  let message = `Exit ${name}?`;
  let text = 'Choose Stay to keep using the app, or Exit to close it.';
  if (running && dirty) {
    message = `Exit ${name} while work is running and changes are unsaved?`;
    text = 'Exiting now will stop the running operation and discard the ' +
      'unsaved changes. This cannot be undone.';
  } else if (running) {
    message = `Exit ${name} while work is running?`;
    text = 'Exiting now will stop the running operation. ' +
      'Stay to let it finish safely.';
  } else if (dirty) {
    message = `Exit ${name} with unsaved changes?`;
    text = 'Exiting now will discard the unsaved changes. ' +
      'Stay to review or save them first.';
  }
  if (detail) text = `${String(detail).slice(0, 300)}\n\n${text}`;
  return {
    type: running || dirty ? 'warning' : 'question',
    title: `Exit ${name}`,
    message,
    detail: text,
    buttons: ['Stay', 'Exit'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

function waitUntil(predicate, timeoutMs = 10000, intervalMs = 100) {
  return new Promise(resolve => {
    const start = Date.now();
    const tick = () => {
      let ok = false;
      try { ok = !!predicate(); } catch { ok = false; }
      if (ok || Date.now() - start >= timeoutMs) return resolve(ok);
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

/* Kill a child and its whole process group. Children are spawned with
   detached:true, so the child pid is its process-group id and a negative
   pid signals grandchildren too (a grandchild that inherited the stdout
   pipe would otherwise survive and keep 'close' from ever firing).
   Falls back to the direct child when there is no group (mock children,
   already-reaped processes). */
function killChildTree(child, signal = 'SIGTERM') {
  if (!child) return false;
  if (Number.isInteger(child.pid) && child.pid > 1) {
    try { process.kill(-child.pid, signal); return true; } catch { /* no group */ }
  }
  try { return child.kill(signal); } catch { return false; }
}

/* Settle a spawn wrapper on 'exit' after a short grace period, not only
   on 'close': 'close' waits for every inherited pipe to close, so a
   grandchild holding stdout/stderr open hangs the wrapper forever even
   after the direct child is dead. The grace period lets buffered output
   drain in the normal case (where 'close' wins and cancels this), then
   the pipes are destroyed and onSettle runs with the exit code.
   Returns a cancel function to call when the wrapper settles normally. */
function watchChildExit(child, onSettle, graceMs = 500) {
  let timer = null;
  const onExit = code => {
    timer = setTimeout(() => {
      for (const s of [child.stdout, child.stderr, child.stdin]) {
        try { if (s && s.destroy) s.destroy(); } catch { /* already closed */ }
      }
      onSettle(code == null ? -1 : code);
    }, graceMs);
  };
  if (child && typeof child.once === 'function') child.once('exit', onExit);
  return () => { if (timer) clearTimeout(timer); };
}

/* SIGTERM every tracked child, wait (bounded), then SIGKILL survivors and
   wait again, so a confirmed exit leaves no zombie/orphaned processes. */
async function killChildrenAndWait(children, { termMs = 1500, killMs = 700 } = {}) {
  const list = [...children].filter(c => c && c.exitCode == null && !c.__backLawExited);
  if (!list.length) { children.clear(); return; }
  const exited = list.map(c => new Promise(resolve => {
    if (c.exitCode != null) return resolve();
    const done = () => { c.__backLawExited = true; resolve(); };
    c.once('exit', done);
    c.once('close', done);
    c.once('error', done);
  }));
  for (const c of list) killChildTree(c, 'SIGTERM');
  await Promise.race([
    Promise.all(exited),
    new Promise(r => setTimeout(r, termMs)),
  ]);
  const survivors = list.filter(c => !c.__backLawExited && c.exitCode == null);
  for (const c of survivors) killChildTree(c, 'SIGKILL');
  if (survivors.length) {
    await Promise.race([
      Promise.all(exited),
      new Promise(r => setTimeout(r, killMs)),
    ]);
  }
  children.clear();
}

function installBackLaw({ app, dialog, ipcMain, appName, getRunning, runningDetail, cleanup, senderGuard, getExitBlock }) {
  /* getExitBlock() returns a reason string when exit must be refused
     outright (e.g. a privileged root write this app cannot stop):
     the close dialog then offers Stay only, and before-quit is
     prevented, so the app never exits leaving that work orphaned. */
  const exitBlock = () => {
    try { return (getExitBlock && getExitBlock()) || ''; }
    catch { return ''; }
  };
  let rendererState = { dirty: false, running: false, detail: '' };
  let confirmed = false;
  let asking = false;
  if (ipcMain && typeof ipcMain.handle === 'function') {
    ipcMain.handle('back-law:state', (event, state) => {
      if (senderGuard) senderGuard(event); // same sender guard as every other channel
      rendererState = {
        dirty: !!(state && state.dirty),
        running: !!(state && state.running),
        detail: String((state && state.detail) || '').slice(0, 300),
      };
      return { ok: true };
    });
  }
  if (app && typeof app.on === 'function') {
    // SIGTERM/SIGINT are handled by Electron/Chromium itself, which
    // starts a quit sequence (before-quit, then window close) without
    // ever calling Node process.on signal handlers. Without this, the
    // Stay/Exit guard blocks the signal behind an unseen dialog and
    // the app never exits (verified in practical launch testing).
    // A programmatic/signal quit is not a window-close click, so it
    // confirms exit and starts child cleanup immediately.
    app.on('before-quit', event => {
      if (exitBlock() && !isSmokeRun()) {
        if (event && event.preventDefault) event.preventDefault();
        return;
      }
      confirmed = true;
      try {
        const r = cleanup && cleanup();
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch { /* cleanup is best-effort on quit */ }
    });
  }
  function guard(win) {
    if (!win || win.__backLawGuarded) return win;
    win.__backLawGuarded = true;
    win.on('close', async event => {
      if (confirmed || isSmokeRun()) return;
      event.preventDefault();
      if (asking) return;
      asking = true;
      try {
        const blocked = exitBlock();
        if (blocked) {
          await dialog.showMessageBox(win, {
            type: 'warning', title: `Exit ${appName}`,
            message: `${appName} cannot exit yet.`,
            detail: blocked, buttons: ['Stay'], defaultId: 0,
            cancelId: 0, noLink: true,
          });
          return;
        }
        let mainRunning = false;
        try { mainRunning = !!(getRunning && getRunning()); } catch { mainRunning = false; }
        const running = mainRunning || rendererState.running;
        const detail = rendererState.detail ||
          (running ? String(runningDetail || '') : '');
        const { response } = await dialog.showMessageBox(win, exitDialogOptions({
          appName, dirty: rendererState.dirty, running, detail,
        }));
        if (response === 1) {
          if (exitBlock()) return; // became un-stoppable while dialog was open
          if (cleanup) {
            // Cleanup is bounded inside each app; the outer race only
            // guarantees the user is never trapped in a hung exit.
            let boundTimer = null;
            await Promise.race([
              Promise.resolve().then(cleanup).catch(() => {}),
              new Promise(r => { boundTimer = setTimeout(r, 30000); }),
            ]).finally(() => clearTimeout(boundTimer));
          }
          confirmed = true;
          if (win && !win.isDestroyed()) win.close();
          else if (app && typeof app.quit === 'function') app.quit();
        }
      } catch { /* dialog failure: stay open rather than exit silently */ }
      finally { asking = false; }
    });
    return win;
  }
  return { guard, isConfirmed: () => confirmed,
    // Signal-driven exit must bypass the Stay/Exit dialog: app.exit()
    // still emits window close, and the guard would otherwise block
    // SIGTERM/SIGINT behind an unseen dialog (verified in launch test).
    confirmExit: () => { confirmed = true; } };
}

module.exports = { isSmokeRun, exitDialogOptions, waitUntil, killChildrenAndWait, installBackLaw, killChildTree, watchChildExit };
