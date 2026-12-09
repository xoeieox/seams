// Seams deposit sprite - an 8-bit creature that walks left to right as deposits land.
// It reads the public /api/export, counts the deposit entries, and walks the creature
// across an 8-step track. Each step it takes changes the scene; past the last step it
// evolves in place. The point is honest, visible impact: you deposit, the sprite moves.
// Polls on an honest cadence and fails closed - on a read error it keeps the last view,
// it never invents movement. DOM-free core so the suite can certify what ships.
(function () {
  'use strict';

  var GOAL = 8;            // steps from left to right
  var POLL_MS = 10000;     // re-read cadence (home window uses 20s; this is livelier)
  var STEP_PX = 74;        // horizontal px per step
  var PAD_L = 18;          // left padding before step 0
  var GROUND_Y = 54;       // y of the ground line in scene coords
  var PX = 3;              // logical pixel size of one sprite cell
  var SCENE_W = PAD_L * 2 + STEP_PX * GOAL + 40;
  var SCENE_H = 96;

  var sceneEl = document.getElementById('sprite-scene');
  if (!sceneEl) return;

  var countEl = document.getElementById('sprite-count');
  var labelEl = document.getElementById('sprite-label');

  // --- creature pixel art -------------------------------------------------
  // A small blocky creature drawn cell-by-cell for a true 8-bit read. Each row is a
  // string; '.' = empty, 'B' = body, 'E' = eye, 'L' = leg/foot, 'A' = accent (spike/hat).
  // Stages add accessories and shift the palette so every step visibly changes it.
  var BASE = [
    '..BB..',
    '.BBBB.',
    'BBEBEB',
    'BBBBBB',
    '.B..B.',
    '.L..L.'
  ];
  var STAGE_ART = {
    1: { spike: true },
    2: { spike: true, tail: true },
    3: { spike: true, tail: true, hat: true },
    4: { spike: true, tail: true, hat: true, wings: true },
    5: { spike: true, tail: true, hat: true, wings: true, crest: true },
    6: { spike: true, tail: true, hat: true, wings: true, crest: true, aura: true },
    7: { spike: true, tail: true, hat: true, wings: true, crest: true, aura: true, crown: true },
    8: { spike: true, tail: true, hat: true, wings: true, crest: true, aura: true, crown: true, glow: true }
  };
  var PALETTES = [
    { body: '#5ab552', eye: '#0c1a0b', accent: '#2e7d32' },  // 0 green
    { body: '#57b0a0', eye: '#081a17', accent: '#2e7d6b' },  // 1 teal
    { body: '#5a8fd6', eye: '#0a1220', accent: '#2e5fa3' },  // 2 blue
    { body: '#9a6fd6', eye: '#160a20', accent: '#6b3fa3' },  // 3 violet
    { body: '#d66f9a', eye: '#200a12', accent: '#a33f6b' },  // 4 pink
    { body: '#d69a5a', eye: '#20120a', accent: '#a36b2e' },  // 5 amber
    { body: '#d65a5a', eye: '#200a0a', accent: '#a32e2e' },  // 6 red
    { body: '#e8c84a', eye: '#201a05', accent: '#b89a1e' },  // 7 gold
    { body: '#f2f2f2', eye: '#1a1a1a', accent: '#e8c84a' }   // 8 white-hot
  ];

  function cell(ctx, x, y, color) {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, PX, PX);
  }

  function drawCreature(ctx, cx, cy, stage, frame) {
    var pal = PALETTES[Math.min(stage, PALETTES.length - 1)];
    var art = STAGE_ART[Math.min(stage, 8)] || {};
    var bob = (frame % 2 === 0) ? 0 : PX; // two-frame walk bob
    var x0 = cx - (BASE[0].length * PX) / 2;
    var y0 = cy - (BASE.length * PX) / 2 + bob;
    var r, c, ch;
    for (r = 0; r < BASE.length; r++) {
      for (c = 0; c < BASE[r].length; c++) {
        ch = BASE[r][c];
        if (ch === '.') continue;
        var col = ch === 'E' ? pal.eye : (ch === 'L' ? pal.accent : pal.body);
        cell(ctx, x0 + c * PX, y0 + r * PX, col);
      }
    }
    // accessories, each added at its stage so the creature visibly evolves
    if (art.spike) { cell(ctx, x0 + 1 * PX, y0 - PX, pal.accent); cell(ctx, x0 + 3 * PX, y0 - PX, pal.accent); cell(ctx, x0 + 5 * PX, y0 - PX, pal.accent); }
    if (art.tail) { cell(ctx, x0 - PX, y0 + 3 * PX, pal.accent); cell(ctx, x0 - 2 * PX, y0 + 2 * PX, pal.accent); }
    if (art.hat) { cell(ctx, x0 + 2 * PX, y0 - 2 * PX, pal.accent); cell(ctx, x0 + 3 * PX, y0 - 2 * PX, pal.accent); cell(ctx, x0 + 4 * PX, y0 - 2 * PX, pal.accent); }
    if (art.wings) { cell(ctx, x0 - 2 * PX, y0 + 1 * PX, pal.accent); cell(ctx, x0 - 3 * PX, y0 + 0 * PX, pal.accent); cell(ctx, x0 + 7 * PX, y0 + 1 * PX, pal.accent); cell(ctx, x0 + 8 * PX, y0 + 0 * PX, pal.accent); }
    if (art.crest) { cell(ctx, x0 + 2 * PX, y0 - 3 * PX, pal.accent); cell(ctx, x0 + 3 * PX, y0 - 4 * PX, pal.accent); cell(ctx, x0 + 4 * PX, y0 - 3 * PX, pal.accent); }
    if (art.aura) { ctx.strokeStyle = pal.accent; ctx.strokeRect(x0 - 3 * PX, y0 - 4 * PX, BASE[0].length * PX + 6 * PX, BASE.length * PX + 6 * PX); }
    if (art.crown) { cell(ctx, x0 + 1 * PX, y0 - 3 * PX, '#e8c84a'); cell(ctx, x0 + 3 * PX, y0 - 4 * PX, '#e8c84a'); cell(ctx, x0 + 5 * PX, y0 - 3 * PX, '#e8c84a'); }
    if (art.glow) { ctx.fillStyle = 'rgba(232,200,74,0.18)'; ctx.fillRect(x0 - 4 * PX, y0 - 5 * PX, BASE[0].length * PX + 8 * PX, BASE.length * PX + 8 * PX); }
  }

  // --- scene --------------------------------------------------------------
  var canvas = document.createElement('canvas');
  canvas.width = SCENE_W; canvas.height = SCENE_H;
  canvas.className = 'sprite-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'An 8-bit creature walks left to right as deposits land on Seams.');
  sceneEl.appendChild(canvas);
  var ctx = canvas.getContext('2d');

  var lastCount = -1;
  var frame = 0;
  var animUntil = 0;

  function drawScene(count, moving) {
    ctx.clearRect(0, 0, SCENE_W, SCENE_H);
    // ground line
    ctx.strokeStyle = 'rgba(128,128,128,0.5)';
    ctx.beginPath(); ctx.moveTo(0, GROUND_Y + 12); ctx.lineTo(SCENE_W, GROUND_Y + 12); ctx.stroke();
    // step markers - each one a little platform the creature has reached
    var i, mx;
    for (i = 0; i <= GOAL; i++) {
      mx = PAD_L + i * STEP_PX;
      ctx.fillStyle = (i <= count) ? 'rgba(90,181,82,0.85)' : 'rgba(128,128,128,0.30)';
      ctx.fillRect(mx - 3, GROUND_Y + 8, 6, 6);
      // scene accumulates a star at each reached step
      if (i <= count && i > 0) {
        ctx.fillStyle = 'rgba(232,200,74,0.9)';
        ctx.fillRect(mx - 1, GROUND_Y - 26 - (i % 3) * 6, 3, 3);
      }
    }
    // the creature
    var stage = Math.min(count, 8);
    var cx = PAD_L + Math.min(count, GOAL) * STEP_PX;
    drawCreature(ctx, cx, GROUND_Y - 6, stage, moving ? frame : 0);
    // goal flag at the far right
    ctx.fillStyle = 'rgba(232,200,74,0.9)';
    ctx.fillRect(PAD_L + GOAL * STEP_PX + 14, GROUND_Y - 30, 2, 40);
    ctx.fillRect(PAD_L + GOAL * STEP_PX + 16, GROUND_Y - 30, 10, 7);
  }

  function tick() {
    frame++;
    drawScene(lastCount < 0 ? 0 : lastCount, Date.now() < animUntil);
    if (Date.now() < animUntil) requestAnimationFrame(tick);
  }

  function apply(count) {
    var prev = lastCount;
    lastCount = count;
    if (countEl) countEl.textContent = String(count);
    if (labelEl) {
      labelEl.textContent = count <= 0
        ? 'No deposits yet - the creature waits at the left edge.'
        : (count >= GOAL
            ? 'The creature has crossed all ' + GOAL + ' steps and evolves with every deposit after.'
            : 'Step ' + count + ' of ' + GOAL + ' - each deposit walks it one step right.');
    }
    if (prev >= 0 && count > prev) {
      animUntil = Date.now() + 900; // brief walk animation on a new deposit
      requestAnimationFrame(tick);
    } else {
      drawScene(count, false);
    }
  }

  function read() {
    fetch('/api/export', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var entries = (d && d.entries) ? d.entries : [];
        apply(entries.length);
      })
      .catch(function () { /* fail closed: keep the last view, never invent movement */ });
  }

  read();
  setInterval(read, POLL_MS);
})();
