// The life of a connection: one phone of a platform, from the moment it is there until it is gone or
// starts over. Control, our session, the screen, the app on the screen and the input queue belong to one.
function createLives({ start = () => {}, end = () => {} } = {}) {
  const lives = {};
  let count = 0;

  function finish(p) {
    const life = lives[p];
    if (!life) return;
    delete lives[p];
    end(life);
  }

  function begin(p, id) {
    lives[p] = { p, id, n: ++count };
    start(lives[p]);
  }

  return {
    // id is of the phone that is there now, null if there is none.
    see(p, id) {
      if ((lives[p] ? lives[p].id : null) === id) return;
      finish(p);
      if (id) begin(p, id);
    },
    // The same phone, started over.
    renew(p) {
      const life = lives[p];
      if (!life) return;
      finish(p);
      begin(p, life.id);
    },
    current: (p) => lives[p] || null,
    alive: (life) => !!life && lives[life.p] === life,
  };
}

// What the checks of the cables say. present null: we cannot know right now, so it stays as it is.
// A phone that was let go has no life.
function follow(lives, p, { wanted, present, id }) {
  if (!wanted) lives.see(p, null);
  else if (present !== null) lives.see(p, (present && id) || null);
}

// Everything that ends with a life. The last app and its pids stay, for Save log.
const ending = ({ control, screen, sessions, front }) => ({ p }) => {
  control.release(p);
  screen.end(p);
  front[p] = null;
  sessions.removeOwn(p).catch(() => {});
};

module.exports = { createLives, follow, ending };
