// One owner of the Appium process: it runs exactly while it is wanted, and the last button wins.
const KILL_AFTER = 5000;

// prepare() resolves to a free port, or null if Appium cannot start. launch(port) returns the child.
function createAppiumServer({ prepare, launch, onExit, killAfter = KILL_AFTER }) {
  let state = 'idle'; // idle | preparing | running | stopping
  let wanted = false;
  let final = false; // Quit was pressed
  let child = null;
  let port = null;
  let attempt = 0;
  let killTimer = null;
  let waiting = [];

  function idle() {
    state = 'idle';
    wanted = false;
    port = null;
    waiting.splice(0).forEach((done) => done());
  }

  function begin() {
    state = 'preparing';
    const mine = ++attempt;
    const abandoned = () => mine !== attempt || state !== 'preparing';
    prepare().then((free) => {
      if (abandoned()) return;
      if (!free) return idle();
      const proc = launch(free);
      child = proc;
      port = free;
      state = 'running';
      const gone = (code) => {
        if (child !== proc) return;
        child = null;
        clearTimeout(killTimer);
        onExit(code);
        // A crash leaves it stopped, only Stop followed by Start or Restart launches again.
        if (state === 'stopping' && wanted && !final) return begin();
        idle();
      };
      proc.on('exit', gone);
      // Without a pid it never started, so there will be no exit.
      proc.on('error', () => { if (proc.pid === undefined) gone(null); });
    }).catch(() => { if (!abandoned()) idle(); });
  }

  function end() {
    state = 'stopping';
    const proc = child;
    proc.kill('SIGINT');
    killTimer = setTimeout(() => proc.kill('SIGKILL'), killAfter);
  }

  function start() {
    if (final) return;
    wanted = true;
    if (state === 'idle') begin();
  }

  function stop() {
    wanted = false;
    if (state === 'preparing') idle();
    else if (state === 'running') end();
  }

  function restart() {
    if (final) return;
    wanted = true;
    if (state === 'idle') begin();
    else if (state === 'running') end();
  }

  // Resolves when there is no Appium process and none is on its way.
  function gone() {
    return state === 'idle' ? Promise.resolve() : new Promise((resolve) => waiting.push(resolve));
  }

  function quit() {
    final = true;
    stop();
    return gone();
  }

  return { start, stop, restart, quit, gone, get status() { return state; }, get port() { return port; } };
}

module.exports = { createAppiumServer };
