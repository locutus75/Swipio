'use strict';

/*
 * The "bots are busy" animation shown to participants while a collection's results are hidden
 * (a surprise). Little robots carry anonymous packages around, get frustrated, surprised, have
 * eureka moments, give up for a bit or go completely hyper. It runs until stopped and shows
 * nothing about the real results.
 *
 *   const stop = SwipioBots.mount(container);  // ... later: stop();
 */
window.SwipioBots = (() => {
  const BOT_SVG = `
    <svg viewBox="0 0 60 70" aria-hidden="true">
      <g class="sb-rig">
        <rect class="sb-foot-l sb-tint-dark" x="18" y="60" width="9" height="7" rx="3"/>
        <rect class="sb-foot-r sb-tint-dark" x="33" y="60" width="9" height="7" rx="3"/>
        <line class="sb-limb sb-arm-l" x1="17" y1="52" x2="7" y2="58"/>
        <line class="sb-limb sb-arm-r" x1="43" y1="52" x2="53" y2="58"/>
        <rect class="sb-tint-dark" x="16" y="46" width="28" height="16" rx="6"/>
        <line x1="30" y1="14" x2="30" y2="5" stroke="currentColor" stroke-width="2" opacity=".35"/>
        <circle class="sb-antenna" cx="30" cy="4" r="4"/>
        <rect class="sb-tint" x="7" y="13" width="46" height="35" rx="13"/>
        <rect class="sb-screen" x="13" y="19" width="34" height="22" rx="8"/>
        <rect class="sb-eye" x="19" y="24" width="6" height="7" rx="3"/>
        <rect class="sb-eye" x="35" y="24" width="6" height="7" rx="3"/>
        <path class="sb-mouth sb-m sb-m-smile" d="M25 35 Q30 38 35 35"/>
        <path class="sb-mouth sb-m sb-m-happy" d="M24 34 Q30 41 36 34"/>
        <path class="sb-mouth sb-m sb-m-sad" d="M25 37 Q30 33 35 37"/>
        <path class="sb-mouth sb-m sb-m-angry" d="M24 37 L27 35 L30 37 L33 35 L36 37"/>
        <path class="sb-mouth sb-m sb-m-flat" d="M25 36 L35 36"/>
        <circle class="sb-mouth sb-m sb-m-o" cx="30" cy="36" r="2.4"/>
      </g>
    </svg>`;

  const LINES = {
    pickup: ['This one goes… there!', 'Coming through!', 'Special delivery 📦', 'Mine to sort!', 'Hup hup hup'],
    drop: ['Perfect.', 'Hmm… or not?', 'There you go.', 'One more!', 'Is this right?'],
    eureka: ['EUREKA! 💡', 'Wait… I get it now!', 'Fewest items goes first!', 'Oh! Leftovers!', 'Aha!'],
    surprise: ['Huh?! Two Doppers?', 'Who liked EVERYTHING?', 'Wait, what?', '…that’s a lot of likes', 'Where did that come from?'],
    angry: ['#@%&!', 'It doesn’t ADD UP!', 'Again?!', 'WHO moved my box?', 'Argh!!'],
    despair: ['I can’t do this anymore…', 'Too many likes…', '*sigh*', 'Wake me when it’s done', 'Five more minutes…'],
    cheerUp: ['You got this! 💪', 'Come on, one more!', 'We’re nearly there!'],
    hyper: ['PERFECT!!! 🎉', 'NAILED IT!!', 'SO FAIR!!!', 'Everyone gets one!!', 'Best. Sorting. EVER!'],
    count: ['3… 4… 5… wait', 'Recounting…', 'Carry the one…', 'Checking the list ✓', 'Hmm hmm hmm'],
    dice: ['Tie! Let the dice decide', 'Dice time 🎲', 'Rolling for it…'],
  };
  const STATUS = [
    'Counting all the likes…', 'Checking who wanted what…', 'Making sure nobody gets two Doppers…', 'Rolling dice for ties…',
    'Giving whoever has the fewest a turn…', 'Looking for leftovers…', 'Double-checking the double-check…',
    'Untangling a very popular item…', 'Recalculating… (don’t ask)', 'Wrapping things up…', 'Arguing about fairness…',
  ];
  const SETBACKS = ['Oops, recounting…', 'Hmm, starting that bit over…', 'Someone dropped a box…'];
  const TINTS = ['#ff8e3c', '#ff4d6d', '#1fbf75', '#8a6cff', '#2fb4ff'];
  const HOMES = [[70, 214], [290, 214], [180, 270], [70, 116], [290, 116]];
  const PADS = [[14, 108], [254, 108], [14, 258], [254, 258]];
  const PKGS = ['📦', '🎁', '📦', '🎁', '📦', '🛍️', '📦', '🎁'];

  const rnd = (a, b) => a + Math.random() * (b - a);
  const pick = (list) => list[Math.floor(Math.random() * list.length)];

  function mount(container) {
    let alive = true;
    const timers = new Set();
    // Resolves after `ms`, or never once stopped (so every loop just ends quietly).
    const sleep = (ms) =>
      new Promise((resolve) => {
        const t = setTimeout(() => {
          timers.delete(t);
          if (alive) resolve();
        }, ms);
        timers.add(t);
      });
    const later = (fn, ms) => {
      const t = setTimeout(() => (timers.delete(t), fn()), ms);
      timers.add(t);
    };

    container.classList.add('sb');
    container.innerHTML = `
      <div class="sb-box"><div class="sb-stage" role="img" aria-label="Little robots busily sorting packages"></div></div>
      <div class="sb-progress">
        <div class="sb-bar"><i></i></div>
        <div class="sb-status"><span aria-live="polite"></span><b>0%</b></div>
      </div>`;
    const box = container.querySelector('.sb-box');
    const stage = container.querySelector('.sb-stage');
    const bar = container.querySelector('.sb-bar i');
    const line = container.querySelector('.sb-status span');
    const pct = container.querySelector('.sb-status b');

    // A fixed 360×300 world, scaled to the width available.
    const fit = () => (stage.style.transform = `scale(${box.clientWidth / 360})`);
    const resize = new ResizeObserver(fit);
    resize.observe(box);
    fit();

    const el = (cls, html = '', parent = stage) => {
      const d = document.createElement('div');
      d.className = cls;
      d.innerHTML = html;
      parent.append(d);
      return d;
    };
    const put = (n, x, y) => {
      n._x = x;
      n._y = y;
      n.style.transform = `translate(${x}px, ${y}px)`;
    };
    const glide = (n, x, y, ms, easing = 'ease-in-out') => {
      const a = n.animate([{ transform: `translate(${n._x}px, ${n._y}px)` }, { transform: `translate(${x}px, ${y}px)` }], { duration: ms, easing });
      put(n, x, y);
      return a.finished.catch(() => {});
    };

    // ---- The world: a crate in the middle, four drop-off pads, anonymous packages ----
    put(el('sb-crate', 'SORTING…'), 124, 132);
    PADS.forEach(([x, y]) => put(el('sb-pad'), x, y));
    const spots = [
      ...[[134, 104], [164, 100], [194, 104], [149, 84], [179, 82]].map(([x, y]) => ({ x, y, zone: 'crate' })),
      ...PADS.flatMap(([x, y]) => [0, 1, 2].map((i) => ({ x: x + 4 + i * 29, y: y + 1, zone: 'pad' }))),
    ];
    const pkgs = PKGS.map((emoji, i) => {
      const n = el('sb-pkg', emoji);
      const spot = spots[i < 5 ? i : 5 + (i - 5) * 4];
      spot.taken = true;
      put(n, spot.x, spot.y);
      n.style.zIndex = Math.round(spot.y);
      return { n, spot, busy: false };
    });

    // ---- Bots ----
    const place = (b) => {
      put(b.n, b.x - 28, b.y - 66);
      b.n.style.zIndex = Math.round(b.y);
    };
    const bots = TINTS.map((tint, i) => {
      const n = el('sb-bot', BOT_SVG);
      n.style.setProperty('--tint', tint);
      n.dataset.mood = 'smile';
      const b = { n, x: HOMES[i][0], y: HOMES[i][1], held: null, busy: false };
      place(b);
      return b;
    });
    const mood = (b, m) => (b.n.dataset.mood = m);
    const pose = (b, ...cls) => (b.n.className = ['sb-bot', ...cls.filter(Boolean).map((c) => `sb-${c}`)].join(' '));

    async function walk(b, x, y, { rush = false } = {}) {
      x = Math.max(30, Math.min(330, x));
      y = Math.max(112, Math.min(292, y)); // room above for a speech bubble
      pose(b, 'walking', rush && 'rush', b.held && 'carry');
      const ms = Math.max(300, Math.hypot(x - b.x, y - b.y) * (rush ? 3.2 : 6.5));
      b.x = x;
      b.y = y;
      const moves = [glide(b.n, b.x - 28, b.y - 66, ms)];
      b.n.style.zIndex = Math.round(Math.max(b.y, b.n._y + 66));
      if (b.held) moves.push(glide(b.held.n, x - 14, y - 96, ms));
      await Promise.all(moves);
      b.n.style.zIndex = Math.round(b.y);
      pose(b, b.held && 'carry');
    }

    function say(b, text, ms = 1600) {
      b.bubble?.remove();
      const n = el('sb-bubble', '', b.n);
      n.textContent = text;
      const w = n.offsetWidth;
      const left = b.x - w / 2;
      const right = b.x + w / 2;
      n.style.setProperty('--shift', `${left < 4 ? 4 - left : right > 356 ? 356 - right : 0}px`); // stay inside the stage
      b.bubble = n;
      later(() => n.remove(), ms);
    }
    function emote(b, text, ms = 1400) {
      b.emote?.remove();
      const n = el('sb-emote', text, b.n);
      b.emote = n;
      later(() => n.remove(), ms);
    }
    function burst(x, y, chars, count = 8) {
      for (let i = 0; i < count; i++) {
        const n = el('sb-fx', pick(chars));
        const a = (Math.PI * 2 * i) / count + rnd(-0.3, 0.3);
        const d = rnd(24, 46);
        n.animate(
          [
            { transform: `translate(${x}px, ${y}px) scale(.6)`, opacity: 1 },
            { transform: `translate(${x + Math.cos(a) * d}px, ${y + Math.sin(a) * d}px) scale(1.1)`, opacity: 0 },
          ],
          { duration: rnd(600, 1000), easing: 'ease-out', fill: 'forwards' }
        ).finished.then(() => n.remove(), () => {});
      }
    }
    function puffs(b) {
      for (let i = 0; i < 4; i++) {
        const n = el('sb-fx', '💨');
        const side = i % 2 ? 1 : -1;
        n.animate(
          [
            { transform: `translate(${b.x + side * 22}px, ${b.y - 60}px)`, opacity: 0.9 },
            { transform: `translate(${b.x + side * 40}px, ${b.y - 90}px)`, opacity: 0 },
          ],
          { duration: 700, delay: i * 180, easing: 'ease-out', fill: 'forwards' }
        ).finished.then(() => n.remove(), () => {});
      }
    }

    // ---- Things a bot can do ----
    async function carry(b) {
      const free = pkgs.filter((p) => !p.busy);
      if (!free.length) return countIt(b);
      const p = pick(free);
      p.busy = true;
      await walk(b, p.n._x + 14, p.n._y + 70);
      mood(b, 'happy');
      const from = p.spot;
      from.taken = false;
      b.held = p;
      pose(b, 'carry');
      p.n.style.zIndex = 500;
      await glide(p.n, b.x - 14, b.y - 96, 200);
      if (Math.random() < 0.5) say(b, pick(LINES.pickup), 1200);
      // Mostly from the crate to a pad; sometimes somewhere else entirely.
      const open = spots.filter((s) => !s.taken && s !== from);
      const preferPad = from.zone === 'crate' && Math.random() < 0.8;
      const preferred = open.filter((s) => !preferPad || s.zone === 'pad');
      const to = pick(preferred.length ? preferred : open.length ? open : [from]);
      to.taken = true;
      await walk(b, to.x + 14, to.y + 72, { rush: Math.random() < 0.3 });
      pose(b);
      b.held = null;
      await glide(p.n, to.x, to.y, 260, 'cubic-bezier(.3,1.6,.6,1)');
      p.n.style.zIndex = Math.round(to.y);
      p.spot = to;
      p.busy = false;
      const r = Math.random();
      if (r < 0.25) {
        mood(b, 'o');
        say(b, pick(LINES.drop), 1300);
        await sleep(900);
      } else if (r < 0.4) return hyper(b);
      mood(b, 'smile');
    }

    async function eureka(b) {
      pose(b, 'think');
      mood(b, 'flat');
      emote(b, '🤔', 1500);
      await sleep(1400);
      pose(b);
      mood(b, 'happy');
      emote(b, '💡', 1600);
      say(b, pick(LINES.eureka), 1600);
      burst(b.x, b.y - 80, ['✨', '⭐'], 6);
      await sleep(900);
      return carry(b); // off it goes, full of purpose
    }

    async function surprise(b) {
      mood(b, 'o');
      emote(b, '❗', 1500);
      b.n.animate(
        [
          { transform: `translate(${b.n._x}px, ${b.n._y}px)` },
          { transform: `translate(${b.n._x}px, ${b.n._y - 14}px)` },
          { transform: `translate(${b.n._x}px, ${b.n._y}px)` },
        ],
        { duration: 320, easing: 'ease-out' }
      );
      say(b, pick(LINES.surprise), 1800);
      await sleep(1900);
      mood(b, 'smile');
    }

    async function angry(b) {
      pose(b, 'angry');
      mood(b, 'angry');
      emote(b, '💢', 1900);
      say(b, pick(LINES.angry), 1700);
      puffs(b);
      await sleep(1900);
      pose(b);
      mood(b, 'sad');
      await sleep(500);
      mood(b, 'smile');
    }

    async function despair(b) {
      pose(b, 'slump');
      mood(b, 'sad');
      emote(b, '💧', 2600);
      await sleep(500);
      say(b, pick(LINES.despair), 2200);
      await sleep(rnd(2600, 3600));
      // Sometimes a friend comes over to cheer them up.
      const friend = bots.find((o) => o !== b && !o.busy);
      if (friend && Math.random() < 0.6) {
        friend.busy = true;
        await walk(friend, b.x + (b.x > 180 ? -46 : 46), b.y);
        say(friend, pick(LINES.cheerUp), 1500);
        mood(friend, 'happy');
        await sleep(1300);
        friend.busy = false;
      }
      pose(b);
      mood(b, 'smile');
      emote(b, '😤', 900);
      await sleep(700);
    }

    async function hyper(b) {
      mood(b, 'happy');
      pose(b, 'hyper');
      say(b, pick(LINES.hyper), 1800);
      burst(b.x, b.y - 40, ['✨', '🎉', '⭐', '💖'], 10);
      await sleep(900);
      pose(b, 'cheer');
      await sleep(900);
      await walk(b, b.x + rnd(-70, 70), b.y + rnd(-40, 40), { rush: true }); // a little victory lap
      await walk(b, b.x + rnd(-70, 70), b.y + rnd(-40, 40), { rush: true });
      pose(b);
      mood(b, 'smile');
    }

    async function countIt(b) {
      pose(b, 'think');
      mood(b, 'flat');
      emote(b, '📋', 2200);
      say(b, pick(LINES.count), 2000);
      await sleep(2200);
      pose(b);
      mood(b, Math.random() < 0.5 ? 'smile' : 'o');
    }

    async function dice(b) {
      say(b, pick(LINES.dice), 1300);
      await sleep(500);
      const d = el('sb-dice', '⚀');
      const faces = '⚀⚁⚂⚃⚄⚅';
      put(d, b.x - 15, b.y - 110);
      d.animate(
        [{ transform: `translate(${b.x - 15}px, ${b.y - 110}px) rotate(0)` }, { transform: `translate(${b.x - 15}px, ${b.y - 110}px) rotate(720deg)` }],
        { duration: 900, easing: 'ease-out' }
      );
      for (let i = 0; i < 9; i++) {
        d.textContent = pick(faces);
        await sleep(95);
      }
      await sleep(600);
      d.remove();
      if (Math.random() < 0.5) {
        mood(b, 'happy');
        emote(b, '🙌', 1000);
      } else {
        mood(b, 'sad');
        say(b, 'Best of three?', 1200);
      }
      await sleep(1100);
      mood(b, 'smile');
    }

    async function wander(b) {
      await walk(b, b.x + rnd(-80, 80), b.y + rnd(-50, 50));
      await sleep(rnd(200, 700));
    }

    const ACTIONS = [[carry, 34], [eureka, 9], [surprise, 9], [angry, 9], [despair, 6], [hyper, 6], [countIt, 9], [dice, 7], [wander, 11]];
    const total = ACTIONS.reduce((n, [, w]) => n + w, 0);
    const choose = () => {
      let r = Math.random() * total;
      for (const [fn, w] of ACTIONS) if ((r -= w) < 0) return fn;
      return carry;
    };

    async function life(b, delay) {
      await sleep(delay);
      while (alive) {
        if (b.busy) {
          await sleep(400);
          continue;
        }
        b.busy = true;
        try {
          await choose()(b);
        } catch (err) {
          console.error(err);
        }
        b.busy = false;
        await sleep(rnd(250, 900));
      }
    }

    // A progress bar that never quite gets there.
    let progress = 6;
    async function progressLoop() {
      while (alive) {
        line.textContent = pick(STATUS);
        if (progress > 92 && Math.random() < 0.6) {
          line.textContent = pick(SETBACKS);
          progress = Math.round(rnd(35, 60));
        } else {
          progress = Math.min(97, progress + Math.round(rnd(3, 14)));
        }
        bar.style.width = `${progress}%`;
        pct.textContent = `${progress}%`;
        await sleep(rnd(2400, 3600));
      }
    }

    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      line.textContent = 'The bots are handing everything out…';
      bar.style.width = '60%';
      pct.textContent = '…';
    } else {
      bots.forEach((b, i) => life(b, 300 + i * 450));
      progressLoop();
    }

    return function stop() {
      alive = false;
      timers.forEach(clearTimeout);
      timers.clear();
      resize.disconnect();
      stage.getAnimations?.({ subtree: true }).forEach((a) => a.cancel());
    };
  }

  return { mount };
})();
